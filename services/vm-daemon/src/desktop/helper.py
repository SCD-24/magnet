
import json, sys
# Modes other than ui_tree: `find <text>`, `hash`, `observe`, `set_value <x> <y> <value>` and
# `guarded_click <snapshot> <x> <y> <button>` each print one JSON object. ui_tree (`<max-nodes> <max-bytes>`) follows below, unchanged.
MODE_CHARS, MODE_VISITS, MODE_DEPTH, MODE_PARENTS, MODE_ANCESTORS = 400, 4000, 64, 16, 4
SECRET_ROLES = {"password text"}
SECRET_NAME_HINTS = ("password", "passcode", "passphrase")
def is_secret(role, name):
    n = (name or "").lower()
    return role in SECRET_ROLES or (role in ("entry", "text") and any(h in n for h in SECRET_NAME_HINTS))
def x_display():
    from Xlib import display as xdisplay
    return xdisplay.Display()
def wm_title(w):
    try:
        n = w.get_wm_name()
    except Exception:
        return ""
    if isinstance(n, bytes):
        return n.decode("utf-8", "replace")
    return n or ""
def viewable_windows(d):
    from Xlib import X
    out = []
    for w in d.screen().root.query_tree().children:
        try:
            if w.get_attributes().map_state == X.IsViewable:
                out.append((w, w.get_geometry()))
        except Exception:
            continue
    return out
def active_frame():
    import pyatspi
    frames = [f for app in pyatspi.Registry.getDesktop(0) if app for f in app if f]
    active = [f for f in frames if f.getState().contains(pyatspi.STATE_ACTIVE)]
    return (active or frames or [None])[0]
def acc_text(acc):
    try:
        t = acc.queryText()
        return t.getText(0, min(t.characterCount, MODE_CHARS))
    except Exception:
        pass
    try:
        return str(acc.queryValue().currentValue)
    except Exception:
        return None
def children(acc):
    try:
        return [c for c in (acc.getChildAtIndex(i) for i in range(acc.childCount)) if c is not None]
    except Exception:
        return []
def showing(acc):
    import pyatspi
    try:
        return acc.getState().contains(pyatspi.STATE_SHOWING)
    except Exception:
        return False
def walk(root, keep):
    stack, visits = [root], 0
    while stack and visits < MODE_VISITS:
        acc = stack.pop()
        visits += 1
        if not showing(acc):
            continue
        if keep(acc):
            return acc
        stack.extend(reversed(children(acc)))
    return None
def describe(acc):
    import pyatspi
    e = acc.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    return {"role": acc.getRoleName(), "name": (acc.name or "")[:MODE_CHARS], "bounds": [e.x, e.y, e.width, e.height]}
def find_window(text):
    for w, g in viewable_windows(x_display()):
        name = wm_title(w)
        if text in name:
            return {"role": "window", "name": name[:MODE_CHARS], "bounds": [g.x, g.y, g.width, g.height]}
    return None
def mode_find(args):
    text = args[0]
    out = {"match": find_window(text)}
    if out["match"] is not None:
        return out
    try:
        frame = active_frame()
        hit = frame and walk(frame, lambda a: text in (a.name or "") or text in (acc_text(a) or ""))
        out["match"] = describe(hit) if hit else None
    except Exception:
        out["error"] = "accessibility"
    return out
def screen_hash(d):
    import hashlib
    from Xlib import X
    s = d.screen()
    image = s.root.get_image(0, 0, s.width_in_pixels, s.height_in_pixels, X.ZPixmap, 0xffffffff)
    return hashlib.sha256(image.data).hexdigest()
def focus_title(d):
    w = d.get_input_focus().focus
    for _ in range(MODE_PARENTS):
        if not getattr(w, "id", 0) or not hasattr(w, "query_tree"):
            return ""
        name = wm_title(w)
        if name:
            return name
        w = w.query_tree().parent
    return ""
def focused_acc():
    import pyatspi
    frame = active_frame()
    if frame is None:
        return None
    return walk(frame, lambda a: a.getState().contains(pyatspi.STATE_FOCUSED))
def focus_record(title):
    try:
        acc = focused_acc()
    except Exception:
        acc = None
    if acc is None:
        return {"window_title": title[:MODE_CHARS], "role": "", "name": ""} if title else None
    rec = {"window_title": title[:MODE_CHARS], "role": acc.getRoleName(), "name": (acc.name or "")[:MODE_CHARS]}
    v = acc_text(acc)
    if v is not None and not is_secret(rec["role"], rec["name"]):
        rec["value"] = v
    return rec
def attempt(f, *args):
    try:
        return f(*args)
    except Exception:
        return None
def mode_hash(args):
    return {"hash": attempt(screen_hash, x_display())}
def mode_observe(args):
    d = x_display()
    title = attempt(focus_title, d) or ""
    return {"hash": attempt(screen_hash, d), "focused": focus_record(title)}
def acc_at(x, y):
    import pyatspi
    acc = active_frame()
    for _ in range(MODE_DEPTH):
        child = attempt(lambda: acc.queryComponent().getAccessibleAtPoint(x, y, pyatspi.DESKTOP_COORDS))
        if child is None or child == acc:
            return acc
        acc = child
    return acc
def by_value(acc, value):
    try:
        iv = acc.queryValue()
    except Exception:
        return None
    try:
        v = float(value)
    except ValueError:
        return "not_numeric"
    if iv.minimumValue < iv.maximumValue and not iv.minimumValue <= v <= iv.maximumValue:
        return "out_of_range"
    iv.currentValue = v
    return "ok"
def option_index(holder, value):
    try:
        holder.querySelection()
    except Exception:
        return None
    names = [c.name for c in children(holder)]
    return names.index(value) if value in names else -1
def by_selection(acc, value):
    seen = False
    for holder in [acc] + children(acc):
        i = option_index(holder, value)
        if i is None:
            continue
        seen = True
        if i >= 0:
            return "ok" if holder.querySelection().selectChild(i) else "rejected"
    return "no_matching_option" if seen else None
def by_text(acc, value):
    try:
        et = acc.queryEditableText()
    except Exception:
        return None
    return "ok" if et.setTextContents(value) else "rejected"
def apply_value(acc, value):
    errors = []
    for setter in (by_value, by_selection, by_text):
        r = setter(acc, value)
        if r == "ok":
            return r
        if r:
            errors.append(r)
    return errors[0] if errors else None
def current_value(acc):
    if is_secret(acc.getRoleName(), acc.name):
        return None
    v = acc_text(acc)
    if v is not None:
        return v
    return selected_name(acc)
def selected_name(acc):
    for holder in [acc] + children(acc):
        name = attempt(lambda: holder.querySelection().getSelectedChild(0).name)
        if name is not None:
            return name
    return ""
def ancestors(acc):
    out = []
    while acc is not None and len(out) < MODE_ANCESTORS:
        out.append(acc)
        acc = acc.parent
    return out
def set_value_at(x, y, value):
    hit = acc_at(x, y)
    if hit is None:
        return {"ok": False, "error": "no_element"}
    for acc in ancestors(hit):
        r = apply_value(acc, value)
        if r is None:
            continue
        rec = {"ok": r == "ok", "role": acc.getRoleName(), "name": (acc.name or "")[:MODE_CHARS]}
        if r == "ok":
            rec["value_after"] = current_value(acc)
        else:
            rec["error"] = r
        return rec
    return {"ok": False, "error": "unsupported", "role": hit.getRoleName()}
def mode_set_value(args):
    try:
        return set_value_at(int(args[0]), int(args[1]), args[2])
    except Exception:
        return {"ok": False, "error": "accessibility"}
STACK_MAX = 64
def stack_of(d):
    from Xlib import X
    out = []
    for w, g in viewable_windows(d):
        try:
            if w.get_attributes().win_class == X.InputOnly:
                continue
        except Exception:
            continue
        out.append([w.id, g.x, g.y, g.width, g.height])
    return out[-STACK_MAX:]
def topmost_at(stack, x, y):
    for w in reversed(stack):
        if w[1] <= x < w[1] + w[3] and w[2] <= y < w[2] + w[4]:
            return w[0]
    return None
def covering_window(snap, stack, x, y):
    # Only a point the last ui_tree described (a window was there) can be covered; a point it
    # saw no window at is not guarded. Returns (True, new top window id or None) when it changed.
    was = topmost_at(snap, x, y)
    if was is None:
        return None
    now = topmost_at(stack, x, y)
    return None if now == was else (True, now)
def window_title(d, wid):
    try:
        return wm_title(d.create_resource_object("window", wid))
    except Exception:
        return ""
def check_cover(snap, x, y):
    d = x_display()
    hit = covering_window(snap, stack_of(d), x, y)
    if hit is None:
        return None
    now = hit[1]
    return {"id": now, "name": window_title(d, now)[:MODE_CHARS] if now else ""}
def pointer_position(d):
    p = d.screen().root.query_pointer()
    return p.root_x, p.root_y
def mode_guarded_click(args):
    import subprocess
    try:
        button = args[1]
        at = [int(a) for a in args[2:4]]
        guard_error, hit = None, None
        try:
            snap = json.loads(args[0])
            x, y = at if at else pointer_position(x_display())
            hit = check_cover(snap, x, y)
        except Exception as e:
            guard_error = type(e).__name__
        if hit is not None:
            return {"clicked": False, "covering": hit}
        argv = ["xdotool"] + (["mousemove", str(at[0]), str(at[1])] if at else []) + ["click", button]
        subprocess.run(argv, check=True, timeout=10)
        return {"clicked": True, "guard_error": guard_error}
    except Exception as e:
        return {"clicked": False, "error": type(e).__name__}
MODES = {"find": mode_find, "hash": mode_hash, "observe": mode_observe, "set_value": mode_set_value,
         "guarded_click": mode_guarded_click}
if sys.argv[1] in MODES:
    print(json.dumps(MODES[sys.argv[1]](sys.argv[2:])))
    sys.exit(0)
max_nodes, max_bytes = int(sys.argv[1]), int(sys.argv[2])
VISIT_FACTOR, TEXT_CHARS = 4, 400
sys.setrecursionlimit(max_nodes * VISIT_FACTOR + 100)
from Xlib import X, display as xdisplay
d = xdisplay.Display()
screen = d.screen()
root = screen.root
def title(w):
    try:
        n = w.get_wm_name()
    except Exception:
        return ""
    if isinstance(n, bytes):
        return n.decode("utf-8", "replace")[:TEXT_CHARS]
    return (n or "")[:TEXT_CHARS]
windows = []
for w in root.query_tree().children:
    try:
        if w.get_attributes().map_state != X.IsViewable:
            continue
        g = w.get_geometry()
    except Exception:
        continue
    windows.append({"id": w.id, "name": title(w), "x": g.x, "y": g.y, "width": g.width, "height": g.height})
stack = attempt(stack_of, d)
focused = getattr(d.get_input_focus().focus, "id", None)
DOCS = {"document web", "document frame"}
INTERACTIVE = {"push button", "toggle button", "link", "check box", "radio button", "entry",
               "password text", "combo box", "list item", "page tab", "slider", "spin button",
               "menu item", "check menu item", "radio menu item", "menu", "text"}
LEAVES = INTERACTIVE - {"combo box", "list item", "menu"}
STATIC = {"label", "static", "heading", "paragraph", "caption"}
def collect():
    import pyatspi
    pages, chrome, visited = [], [], [0]
    def states(st):
        names = (("focused", pyatspi.STATE_FOCUSED), ("checked", pyatspi.STATE_CHECKED),
                 ("selected", pyatspi.STATE_SELECTED), ("expanded", pyatspi.STATE_EXPANDED))
        out = [n for n, s in names if st.contains(s)]
        return out + ([] if st.contains(pyatspi.STATE_ENABLED) else ["disabled"])
    def value(acc):
        try:
            t = acc.queryText()
            return t.getText(0, min(t.characterCount, TEXT_CHARS))
        except Exception:
            pass
        try:
            return str(acc.queryValue().currentValue)
        except Exception:
            return None
    def on_screen(e):
        return e.width > 0 and e.height > 0 and e.x + e.width > 0 and e.y + e.height > 0 \
            and e.x < screen.width_in_pixels and e.y < screen.height_in_pixels
    def probe(acc):
        try:
            st = acc.getState()
            if not (st.contains(pyatspi.STATE_SHOWING) and st.contains(pyatspi.STATE_VISIBLE)):
                return None
            return st, acc.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        except Exception:
            return None
    def record(acc, role, e, st, page):
        rec = {"role": role, "name": (acc.name or "")[:TEXT_CHARS], "bounds": [e.x, e.y, e.width, e.height], "page": page}
        if role in STATIC:
            rec["text"] = True
            rec["name"] = rec["name"] or (value(acc) or "")[:TEXT_CHARS]
            return rec
        v = None if is_secret(role, acc.name) else value(acc)
        if v and v != rec["name"]:
            rec["value"] = v[:TEXT_CHARS]
        rec["states"] = states(st)
        return rec
    def visit(acc, page):
        visited[0] += 1
        if visited[0] > max_nodes * VISIT_FACTOR:
            return
        probed = probe(acc)
        if probed is None:
            return
        st, e = probed
        role = acc.getRoleName()
        page = page or role in DOCS
        if on_screen(e) and (role in INTERACTIVE or role in STATIC):
            (pages if page else chrome).append(record(acc, role, e, st, page))
        if role in LEAVES:
            return
        for i in range(acc.childCount):
            c = acc.getChildAtIndex(i)
            if c is not None:
                visit(c, page)
    frames = [f for app in pyatspi.Registry.getDesktop(0) if app for f in app if f]
    active = [f for f in frames if f.getState().contains(pyatspi.STATE_ACTIVE)] or frames[:1]
    if active:
        visit(active[0], False)
    return pages + chrome
records, error = [], None
try:
    records = collect()
except Exception as e:
    error = str(e)[:200]
limit = max_nodes
while True:
    result = {"windows": windows, "focused_window": focused, "records": records[:limit], "dropped": max(len(records) - limit, 0)}
    if stack is not None:
        result["stack"] = stack
    if error:
        result["accessibility_error"] = error
    out = json.dumps(result)
    if len(out) <= max_bytes:
        break
    if limit == 0:
        result.update(windows=[], records=[], dropped=len(records))
        out = json.dumps(result)
        break
    limit = min(limit, len(records)) // 2
print(out)
