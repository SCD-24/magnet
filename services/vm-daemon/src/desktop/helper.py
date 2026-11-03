
import json, sys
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
        return n.decode("utf-8", "replace")
    return n or ""
windows = []
for w in root.query_tree().children:
    try:
        if w.get_attributes().map_state != X.IsViewable:
            continue
        g = w.get_geometry()
    except Exception:
        continue
    windows.append({"id": w.id, "name": title(w), "x": g.x, "y": g.y, "width": g.width, "height": g.height})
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
        v = value(acc)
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
