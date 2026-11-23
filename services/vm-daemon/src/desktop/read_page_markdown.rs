//! The readable part of a dumped DOM as Markdown. The DOM is untrusted page content: it is only
//! parsed and walked here, never run. Boilerplate subtrees are dropped, the main content is
//! picked the way readability does (a landmark, else the block with the most paragraph text),
//! and that block alone is converted.

use std::collections::HashMap;
use std::rc::Rc;

use htmd::HtmlToMarkdown;
use html5ever::serialize::{serialize, SerializeOpts, TraversalScope};
use html5ever::tendril::TendrilSink;
use html5ever::{parse_document, ParseOpts};
use markup5ever_rcdom::{Handle, NodeData, RcDom, SerializableHandle};

use crate::error::DesktopError;
use crate::host::HostError;

/// Deepest element nesting converted. The walks here are iterative, but the converter recurses
/// once per level; Blink's own parser stops nesting at this depth.
pub(super) const MAX_DOM_DEPTH: usize = 512;
/// Elements dropped with their subtree before anything is scored or converted.
const BOILERPLATE_TAGS: [&str; 12] = [
    "script", "style", "noscript", "template", "nav", "footer", "aside", "iframe", "svg", "button",
    "dialog", "select",
];
/// Elements the converter leaves out: media has no readable text, and inline images can be huge.
const SKIPPED_TAGS: [&str; 6] = ["img", "picture", "video", "audio", "canvas", "object"];
/// Elements that name the main content outright.
const MAIN_TAGS: [&str; 2] = ["article", "main"];
/// Fewest characters of text a block needs to be taken as the main content.
const MIN_MAIN_CHARS: usize = 140;
/// A paragraph's text counts in full for its parent and divided by this for its grandparent.
const GRANDPARENT_DIVISOR: usize = 2;

/// The title and readable Markdown of one page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Page {
    /// Text of the first `<title>`, whitespace collapsed; empty when there is none.
    pub(super) title: String,
    /// The main content as Markdown.
    pub(super) markdown: String,
}

/// The [`Page`] of the HTML `dom`.
///
/// # Errors
/// When the DOM nests deeper than [`MAX_DOM_DEPTH`] or cannot be converted.
pub(super) fn page_of(dom: &str) -> Result<Page, DesktopError> {
    let doc = parse_document(RcDom::default(), ParseOpts::default())
        .one(dom)
        .document;
    let elements = pruned_elements(&doc)?;
    let title = elements
        .iter()
        .find(|e| tag(e) == Some("title"))
        .map_or_else(String::new, text_of);
    let main = main_of(&doc, &elements);
    let markdown = HtmlToMarkdown::builder()
        .skip_tags(SKIPPED_TAGS.to_vec())
        .build()
        .convert(html_of(&main)?)
        .map_err(|e| convert_error(&e))?;
    Ok(Page { title, markdown })
}

fn convert_error(e: &std::io::Error) -> DesktopError {
    DesktopError::Host(HostError(format!("read_page cannot convert the page: {e}")))
}

/// The local name of an element; `None` for every other node.
fn tag(node: &Handle) -> Option<&str> {
    match &node.data {
        NodeData::Element { name, .. } => Some(&name.local),
        _ => None,
    }
}

fn is_boilerplate(node: &Handle) -> bool {
    tag(node).is_some_and(|t| BOILERPLATE_TAGS.contains(&t))
}

/// Drops every boilerplate subtree under `doc` and returns the remaining elements in document
/// order; refused when they nest deeper than [`MAX_DOM_DEPTH`].
fn pruned_elements(doc: &Handle) -> Result<Vec<Handle>, DesktopError> {
    let mut elements = Vec::new();
    let mut stack = vec![(doc.clone(), 0_usize)];
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_DOM_DEPTH {
            return Err(DesktopError::InvalidArgument(format!(
                "the page nests deeper than {MAX_DOM_DEPTH} elements"
            )));
        }
        node.children.borrow_mut().retain(|c| !is_boilerplate(c));
        let children = node.children.borrow();
        stack.extend(children.iter().rev().map(|c| (c.clone(), depth + 1)));
        if tag(&node).is_some() {
            elements.push(node.clone());
        }
    }
    Ok(elements)
}

/// The text under `node`, each run of whitespace collapsed to one space.
fn text_of(node: &Handle) -> String {
    let mut words: Vec<String> = Vec::new();
    let mut stack = vec![node.clone()];
    while let Some(n) = stack.pop() {
        if let NodeData::Text { contents } = &n.data {
            words.extend(contents.borrow().split_whitespace().map(str::to_string));
        }
        stack.extend(n.children.borrow().iter().rev().cloned());
    }
    words.join(" ")
}

fn parent_of(node: &Handle) -> Option<Handle> {
    let weak = node.parent.take();
    node.parent.set(weak.clone());
    weak.and_then(|w| w.upgrade())
}

/// The main content: a landmark with enough text, else the best paragraph block, else `<body>`,
/// else the whole document.
fn main_of(doc: &Handle, elements: &[Handle]) -> Handle {
    let is_landmark = |e: &&Handle| {
        let role_main = match &e.data {
            NodeData::Element { attrs, .. } => attrs
                .borrow()
                .iter()
                .any(|a| &*a.name.local == "role" && &*a.value == "main"),
            _ => false,
        };
        tag(e).is_some_and(|t| MAIN_TAGS.contains(&t)) || role_main
    };
    elements
        .iter()
        .filter(is_landmark)
        .find(|e| text_of(e).chars().count() >= MIN_MAIN_CHARS)
        .cloned()
        .or_else(|| best_block(elements))
        .or_else(|| elements.iter().find(|e| tag(e) == Some("body")).cloned())
        .unwrap_or_else(|| doc.clone())
}

/// The element whose paragraphs hold the most text (readability's scoring: a paragraph counts
/// for its parent and, divided by [`GRANDPARENT_DIVISOR`], its grandparent).
fn best_block(elements: &[Handle]) -> Option<Handle> {
    let mut scores: HashMap<*const markup5ever_rcdom::Node, (Handle, usize)> = HashMap::new();
    let mut credit = |node: Handle, chars: usize| {
        scores.entry(Rc::as_ptr(&node)).or_insert((node, 0)).1 += chars;
    };
    for p in elements.iter().filter(|e| tag(e) == Some("p")) {
        let chars = text_of(p).chars().count();
        let Some(parent) = parent_of(p) else { continue };
        if let Some(grandparent) = parent_of(&parent) {
            credit(grandparent, chars / GRANDPARENT_DIVISOR);
        }
        credit(parent, chars);
    }
    scores
        .into_values()
        .filter(|(_, score)| *score >= MIN_MAIN_CHARS)
        .max_by_key(|(_, score)| *score)
        .map(|(node, _)| node)
}

/// `node` serialized back to HTML: the element itself, or a document's children.
fn html_of(node: &Handle) -> Result<String, DesktopError> {
    let scope = match node.data {
        NodeData::Document => TraversalScope::ChildrenOnly(None),
        _ => TraversalScope::IncludeNode,
    };
    let opts = SerializeOpts {
        traversal_scope: scope,
        ..SerializeOpts::default()
    };
    let mut out = Vec::new();
    serialize(&mut out, &SerializableHandle::from(node.clone()), opts)
        .map_err(|e| convert_error(&e))?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}
