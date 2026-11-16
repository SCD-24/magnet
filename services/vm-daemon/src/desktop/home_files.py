"""Home file helper, run as the agent's own Linux user with a cleared environment.

Reads one JSON request {"kind", "args"} on stdin and prints one JSON result on stdout. Every
path is resolved under $HOME one component at a time with O_NOFOLLOW and a directory fd, so no
symlink is ever followed; `..`, NUL and backslash are refused. Expected failures print
{"error": code}. Anything else exits non-zero with nothing on stdout, so no file content can
leak through an error; only an edit's no_match/not_unique answer quotes the matching lines.
"""
import errno, hashlib, json, os, re, secrets, stat, sys, time

# Characters one read returns; bytes of a file read, edited or hashed; bytes one write takes.
READ_MAX_CHARS, READ_MAX_BYTES, WRITE_MAX_BYTES = 24_000, 16 * 1024 * 1024, 256 * 1024
# Entries per list page; default and most grep matches and glob paths; characters per line.
LIST_PAGE, SEARCH_DEFAULT_RESULTS, GREP_MAX_RESULTS, GLOB_MAX_RESULTS = 100, 50, 100, 200
LINE_MAX_CHARS, CONTEXT_LINES_MAX = 200, 5
# A grep or glob walk stops after this many entries or seconds and says `truncated`.
WALK_MAX_ENTRIES, WALK_MAX_SECONDS = 2_000, 5
# A file with a NUL byte in its first SNIFF_BYTES is not text.
SNIFF_BYTES, CHUNK_BYTES = 8 * 1024, 64 * 1024
SKIPPED_DIRS = frozenset({".git", "node_modules", "target"})
FILE_MODE, DIR_MODE, PERM_BITS, UMASK = 0o600, 0o700, 0o777, 0o077
TMP_TOKEN_BYTES, EXIT_FAILED = 8, 2
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC
TMP_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
GLOB_TOKENS = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}

class Refused(Exception):
    """An expected failure: printed as {"error": code} plus any extra fields."""
    def __init__(self, code, **extra):
        super().__init__(code)
        self.result = {"error": code, **extra}

def segments(path):
    """The components of a home path; `.` and empty components are dropped."""
    if "\0" in path or "\\" in path or path.startswith("/"):
        raise Refused("bad_path")
    parts = [p for p in path.split("/") if p not in ("", ".")]
    if ".." in parts:
        raise Refused("bad_path")
    return parts

def lstat_at(dir_fd, name):
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None

def open_dir_at(dir_fd, name, create):
    st = lstat_at(dir_fd, name)
    if st is None and create:
        os.mkdir(name, DIR_MODE, dir_fd=dir_fd)
    elif st is None:
        raise Refused("not_found")
    elif stat.S_ISLNK(st.st_mode):
        raise Refused("link_refused")
    elif not stat.S_ISDIR(st.st_mode):
        raise Refused("not_found")
    try:
        return os.open(name, DIR_FLAGS, dir_fd=dir_fd)
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.ENOTDIR):
            raise Refused("link_refused") from None
        raise

def walk_dirs(parts, create=False):
    """An fd of the folder `parts` names under $HOME, never following a symlink."""
    fd = os.open(os.environ["HOME"], DIR_FLAGS)
    for name in parts:
        try:
            nxt = open_dir_at(fd, name, create)
        finally:
            os.close(fd)
        fd = nxt
    return fd

def in_parent(path, action, create=False):
    """Runs action(parent fd, leaf name) for the file `path` names."""
    parts = segments(path)
    if not parts:
        raise Refused("bad_path")
    parent = walk_dirs(parts[:-1], create)
    try:
        return action(parent, parts[-1])
    finally:
        os.close(parent)

def check_regular(st):
    if st is None:
        raise Refused("not_found")
    if stat.S_ISLNK(st.st_mode):
        raise Refused("link_refused")
    if stat.S_ISDIR(st.st_mode):
        raise Refused("is_directory")
    if not stat.S_ISREG(st.st_mode):
        raise Refused("bad_path")

def check_writable(st):
    """The permission bits a replacement keeps; refuses links and hard-linked files."""
    check_regular(st)
    if st.st_nlink > 1:
        raise Refused("link_refused")
    return stat.S_IMODE(st.st_mode) & PERM_BITS

def open_file(dir_fd, name):
    check_regular(lstat_at(dir_fd, name))
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=dir_fd)
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise Refused("link_refused") from None
        if e.errno == errno.ENOENT:
            raise Refused("not_found") from None
        raise
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Refused("bad_path")
    return fd

def read_all(fd, limit):
    chunks, total = [], 0
    while True:
        chunk = os.read(fd, CHUNK_BYTES)
        if not chunk:
            return b"".join(chunks)
        total += len(chunk)
        if total > limit:
            raise Refused("too_large")
        chunks.append(chunk)

def decode_text(data):
    if b"\0" in data[:SNIFF_BYTES]:
        raise Refused("not_text")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("not_text") from None

def load_text(dir_fd, name):
    fd = open_file(dir_fd, name)
    try:
        data = read_all(fd, READ_MAX_BYTES)
    finally:
        os.close(fd)
    return data, decode_text(data)

def file_sha(dir_fd, name):
    fd = open_file(dir_fd, name)
    digest = hashlib.sha256()
    try:
        for chunk in iter(lambda: os.read(fd, CHUNK_BYTES), b""):
            digest.update(chunk)
    finally:
        os.close(fd)
    return digest.hexdigest()

def check_version(dir_fd, name, expected):
    if expected and file_sha(dir_fd, name) != expected:
        raise Refused("version_mismatch")

def int_arg(text, default):
    return int(text) if text else default

def do_read(path, offset, max_chars):
    offset, max_chars = int_arg(offset, 0), int_arg(max_chars, READ_MAX_CHARS)
    if offset < 0 or not 1 <= max_chars <= READ_MAX_CHARS:
        raise ValueError("read range")
    data, text = in_parent(path, load_text)
    content = text[offset:offset + max_chars]
    end = offset + len(content)
    return {"content": content, "sha256": hashlib.sha256(data).hexdigest(), "offset": offset,
            "next_offset": end if end < len(text) else None, "total_chars": len(text)}

def list_entry(dir_fd, name):
    st = lstat_at(dir_fd, name)
    if st is None:
        return None
    kind = "link" if stat.S_ISLNK(st.st_mode) else "dir" if stat.S_ISDIR(st.st_mode) else "file"
    return {"name": name, "kind": kind, "size": st.st_size}

def do_list(prefix, cursor):
    segments(prefix)
    head, _, leaf = prefix.rpartition("/")
    leaf = "" if leaf == "." else leaf
    fd = walk_dirs(segments(head))
    try:
        names = sorted(n for n in os.listdir(fd) if n.startswith(leaf) and n > cursor)
        page = names[:LIST_PAGE]
        entries = [e for e in (list_entry(fd, n) for n in page) if e is not None]
    finally:
        os.close(fd)
    return {"entries": entries, "next_cursor": page[-1] if len(names) > LIST_PAGE else None}

class Budget:
    """The entries and seconds a grep or glob walk may spend."""
    def __init__(self):
        self.left = WALK_MAX_ENTRIES
        self.deadline = time.monotonic() + WALK_MAX_SECONDS
        self.truncated = False
    def spend(self):
        self.left -= 1
        if self.left < 0 or time.monotonic() > self.deadline:
            self.truncated = True
        return not self.truncated

def walk(fd, rel, skip, budget):
    """Yields (folder fd, name, path under the walk's root) of every regular file."""
    try:
        names = sorted(os.listdir(fd))
    except OSError:
        return
    for name in names:
        if not budget.spend():
            return
        st = lstat_at(fd, name)
        if st is not None and stat.S_ISREG(st.st_mode):
            yield fd, name, rel + name
        elif st is not None and stat.S_ISDIR(st.st_mode) and name not in skip:
            yield from walk_into(fd, name, rel + name + "/", skip, budget)

def walk_into(fd, name, rel, skip, budget):
    try:
        sub = os.open(name, DIR_FLAGS, dir_fd=fd)
    except OSError:
        return
    try:
        yield from walk(sub, rel, skip, budget)
    finally:
        os.close(sub)

def search(path, budget):
    """Yields (folder fd, name, path under the search root, "~/" path) of every file below."""
    parts = segments(path)
    base = "~/" + "".join(p + "/" for p in parts)
    root = walk_dirs(parts)
    try:
        for fd, name, rel in walk(root, "", SKIPPED_DIRS.difference(parts), budget):
            yield fd, name, rel, base + rel
    finally:
        os.close(root)

def grep_file(fd, name, home_path, rx, found):
    """Appends the file's matching lines to found, up to its capacity."""
    try:
        fh = os.fdopen(open_file(fd, name), "rb")
    except (Refused, OSError):
        return
    with fh:
        if b"\0" in fh.read(SNIFF_BYTES):
            return
        fh.seek(0)
        for number, raw in enumerate(fh, 1):
            text = raw.decode("utf-8", "replace").rstrip("\r\n")
            if rx.search(text):
                found.append({"path": home_path, "line": number, "text": text[:LINE_MAX_CHARS]})
            if len(found) >= found.capacity:
                return

class Found(list):
    def __init__(self, capacity):
        super().__init__()
        self.capacity = capacity

def do_grep(path, pattern, ignore_case, max_results):
    found = Found(min(int_arg(max_results, SEARCH_DEFAULT_RESULTS), GREP_MAX_RESULTS))
    rx = re.compile(pattern, re.IGNORECASE if ignore_case == "true" else 0)
    budget = Budget()
    for fd, name, _, home_path in search(path, budget):
        grep_file(fd, name, home_path, rx, found)
        if len(found) >= found.capacity:
            budget.truncated = True
            break
    return {"matches": list(found), "truncated": budget.truncated}

def glob_regex(pattern):
    pieces = re.split(r"(\*\*/|\*\*|\*|\?)", pattern)
    return re.compile("".join(GLOB_TOKENS.get(p, re.escape(p)) for p in pieces) + r"\Z", re.S)

def do_glob(path, pattern, max_results):
    limit = min(int_arg(max_results, SEARCH_DEFAULT_RESULTS), GLOB_MAX_RESULTS)
    rx, budget, paths = glob_regex(pattern), Budget(), []
    for _, _, rel, home_path in search(path, budget):
        if rx.match(rel):
            paths.append(home_path)
        if len(paths) >= limit:
            budget.truncated = True
            break
    return {"paths": paths, "truncated": budget.truncated}

def write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]

def replace_file(dir_fd, name, data, mode):
    """Writes data to a new file in the same folder, then renames it over name."""
    tmp = ".home-files-" + secrets.token_hex(TMP_TOKEN_BYTES) + ".tmp"
    fd = os.open(tmp, TMP_FLAGS, FILE_MODE, dir_fd=dir_fd)
    try:
        try:
            write_all(fd, data)
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except BaseException:
        os.unlink(tmp, dir_fd=dir_fd)
        raise
    return {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}

def write_at(dir_fd, name, data, expected, must_not_exist):
    st = lstat_at(dir_fd, name)
    if st is None and expected:
        raise Refused("not_found")
    if st is None:
        return replace_file(dir_fd, name, data, FILE_MODE)
    if must_not_exist:
        raise Refused("exists")
    mode = check_writable(st)
    check_version(dir_fd, name, expected)
    return replace_file(dir_fd, name, data, mode)

def do_write(path, content, expected, must_not_exist):
    data = content.encode("utf-8")
    if len(data) > WRITE_MAX_BYTES:
        raise Refused("too_large")
    def write(dir_fd, name):
        return write_at(dir_fd, name, data, expected, must_not_exist == "1")

    return in_parent(path, write, create=not expected)

def match_lines(text, old):
    """The lines (number and text) where old starts, at most CONTEXT_LINES_MAX."""
    lines, start = [], text.find(old)
    while start != -1 and len(lines) < CONTEXT_LINES_MAX:
        first = text.rfind("\n", 0, start) + 1
        end = text.find("\n", start)
        line = text[first:] if end == -1 else text[first:end]
        lines.append({"line": text.count("\n", 0, start) + 1, "text": line[:LINE_MAX_CHARS]})
        start = text.find(old, start + 1)
    return lines

def apply_edit(text, edit, index):
    old, new = edit["old_string"], edit["new_string"]
    count = text.count(old)
    if count == 1:
        return text.replace(old, new, 1)
    if count == 0:
        raise Refused("no_match", edit_index=index)
    raise Refused("not_unique", edit_index=index, lines=match_lines(text, old))

def edit_at(dir_fd, name, edits, expected):
    mode = check_writable(lstat_at(dir_fd, name))
    data, text = load_text(dir_fd, name)
    if expected and hashlib.sha256(data).hexdigest() != expected:
        raise Refused("version_mismatch")
    for index, edit in enumerate(edits):
        text = apply_edit(text, edit, index)
    return replace_file(dir_fd, name, text.encode("utf-8"), mode)

def do_edit(path, edits_json, expected):
    edits = json.loads(edits_json)
    if not isinstance(edits, list) or not edits:
        raise ValueError("edits")
    return in_parent(path, lambda d, n: edit_at(d, n, edits, expected))

def delete_at(dir_fd, name, expected):
    check_regular(lstat_at(dir_fd, name))
    check_version(dir_fd, name, expected)
    os.unlink(name, dir_fd=dir_fd)
    return {"deleted": True}

def do_delete(path, expected):
    return in_parent(path, lambda d, n: delete_at(d, n, expected))

# Each kind's action; its parameters are the kind's string arguments, in order.
KINDS = {"home_read": do_read, "home_list": do_list, "home_grep": do_grep, "home_glob": do_glob,
         "home_write": do_write, "home_edit": do_edit, "home_delete": do_delete}

def answer(request):
    action, args = KINDS[request["kind"]], request["args"]
    if len(args) != action.__code__.co_argcount or not all(isinstance(a, str) for a in args):
        raise ValueError("arguments")
    try:
        return action(*args)
    except Refused as refused:
        return refused.result

def main():
    os.umask(UMASK)
    try:
        result = answer(json.loads(sys.stdin.buffer.read()))
    except Exception:
        sys.exit(EXIT_FAILED)
    sys.stdout.write(json.dumps(result))

main()
