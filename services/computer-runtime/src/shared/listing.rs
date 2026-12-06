//! One `ListObjectsV2` page of the shared-files bucket, parsed fail-closed (#1430, R6).
//!
//! The reader is deliberately small and strict, like [`BucketVersioning::parse`]
//! (`objects.rs`): a document that is not a `ListBucketResult` of this bucket, a page that says it
//! is truncated but has no key, keys out of order, an unreadable `LastModified` or `Size`, a
//! `CommonPrefixes` or `EncodingType` element (the request asks for neither) all fail the page, so
//! the backfill stops instead of acting on a page it did not understand. A key is the text between
//! its tags with the XML entities decoded (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` and numeric
//! references), so the next page can start after it; any other `&` fails the page. A page that is
//! truncated must also carry a `NextContinuationToken` (its value is never read or kept).
//!
//! [`BucketVersioning::parse`]: super::BucketVersioning::parse

/// One object of a listing page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedObject {
    /// The object key, as the store reports it.
    pub key: String,
    /// `LastModified` in Unix seconds, the store's clock.
    pub last_modified: i64,
    /// Size in bytes.
    pub size: i64,
}

/// One page of keys in key order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListPage {
    /// The page's objects, strictly ascending by key and all after the page's `start_after`.
    pub objects: Vec<ListedObject>,
    /// More keys follow (`IsTruncated`). A truncated page always has at least one object.
    pub truncated: bool,
}

/// Why a page was refused. The text names no bucket, key or URL.
fn bad(what: &str) -> String {
    format!("listing answer refused: {what}")
}

impl ListPage {
    /// Reads one `ListBucketResult` page for `bucket`, asked for at most `max_keys` keys after
    /// `start_after`.
    ///
    /// # Errors
    /// A text without bucket, key or URL when the page is not understood or breaks a rule above.
    pub fn parse(
        xml: &str,
        bucket: &str,
        start_after: Option<&str>,
        max_keys: usize,
    ) -> Result<Self, String> {
        let mut doc = xml.trim();
        if doc.starts_with("<?xml") {
            doc = doc
                .split_once("?>")
                .ok_or_else(|| bad("not a ListBucketResult"))?
                .1
                .trim_start();
        }
        let rest = doc
            .strip_prefix('<')
            .ok_or_else(|| bad("not a ListBucketResult"))?;
        let name_end = rest
            .find(|c: char| c.is_whitespace() || c == '>' || c == '/')
            .ok_or_else(|| bad("not a ListBucketResult"))?;
        if &rest[..name_end] != "ListBucketResult" {
            return Err(bad("not a ListBucketResult"));
        }
        let start_tag_end = rest
            .find('>')
            .ok_or_else(|| bad("not a ListBucketResult"))?;
        if rest[..start_tag_end].ends_with('/') {
            return Err(bad("empty document"));
        }
        let body = rest[start_tag_end + 1..]
            .strip_suffix("</ListBucketResult>")
            .ok_or_else(|| bad("not a ListBucketResult"))?;
        Self::parse_children(body, bucket, start_after, max_keys)
    }

    fn parse_children(
        mut body: &str,
        bucket: &str,
        start_after: Option<&str>,
        max_keys: usize,
    ) -> Result<Self, String> {
        let (mut name, mut truncated, mut has_token) = (None, None, false);
        let mut objects: Vec<ListedObject> = Vec::new();
        loop {
            body = body.trim_start();
            if body.is_empty() {
                break;
            }
            let (tag, text, after) = next_element(body)?;
            body = after;
            match tag {
                "Name" => name = Some(text),
                "IsTruncated" => {
                    truncated = Some(match text {
                        "true" => true,
                        "false" => false,
                        _ => return Err(bad("IsTruncated is neither true nor false")),
                    });
                }
                "NextContinuationToken" => has_token = !text.is_empty(),
                "Contents" => {
                    let object = parse_contents(text)?;
                    let floor = objects.last().map(|o| o.key.as_str()).or(start_after);
                    if floor.is_some_and(|f| object.key.as_str() <= f) {
                        return Err(bad("keys are not in ascending order"));
                    }
                    objects.push(object);
                    if objects.len() > max_keys {
                        return Err(bad("more keys than asked for"));
                    }
                }
                // The request names no delimiter and no encoding: either one means the answer is
                // not to this request.
                "CommonPrefixes" | "EncodingType" | "Delimiter" => {
                    return Err(bad("unexpected element"));
                }
                _ => {}
            }
        }
        if name != Some(bucket) {
            return Err(bad("answer is for another bucket"));
        }
        let truncated = truncated.ok_or_else(|| bad("IsTruncated is missing"))?;
        if truncated && (objects.is_empty() || !has_token) {
            return Err(bad("a truncated page has no keys or no continuation token"));
        }
        Ok(Self { objects, truncated })
    }
}

/// The element at the start of `s`: its name, its text (everything up to the first closing tag of
/// that name) and what follows it. A self-closing element has empty text.
fn next_element(s: &str) -> Result<(&str, &str, &str), String> {
    let rest = s
        .strip_prefix('<')
        .ok_or_else(|| bad("text between elements"))?;
    let name_end = rest
        .find(|c: char| c.is_whitespace() || c == '>' || c == '/')
        .ok_or_else(|| bad("unterminated element"))?;
    let name = &rest[..name_end];
    let tag_end = rest.find('>').ok_or_else(|| bad("unterminated element"))?;
    if name.is_empty() || name.starts_with('/') || name.contains(':') {
        return Err(bad("unexpected tag"));
    }
    if rest[..tag_end].ends_with('/') {
        return Ok((name, "", &rest[tag_end + 1..]));
    }
    let inner = &rest[tag_end + 1..];
    let close = format!("</{name}>");
    let (text, after) = inner
        .split_once(&close)
        .ok_or_else(|| bad("unterminated element"))?;
    Ok((name, text, after))
}

fn parse_contents(mut body: &str) -> Result<ListedObject, String> {
    let (mut key, mut modified, mut size) = (None, None, None);
    loop {
        body = body.trim_start();
        if body.is_empty() {
            break;
        }
        let (tag, text, after) = next_element(body)?;
        body = after;
        match tag {
            "Key" => key = Some(unescape(text)?),
            "LastModified" => {
                modified = Some(parse_utc(text).ok_or_else(|| bad("LastModified not understood"))?);
            }
            "Size" => size = text.parse::<i64>().ok().filter(|n| *n >= 0),
            _ => {}
        }
    }
    match (key, modified, size) {
        (Some(key), Some(last_modified), Some(size)) if !key.is_empty() => Ok(ListedObject {
            key,
            last_modified,
            size,
        }),
        _ => Err(bad("an entry lacks Key, LastModified or Size")),
    }
}

/// `text` with the XML entities decoded; a `&` that starts anything else, or a `<` left in the
/// text, fails.
fn unescape(text: &str) -> Result<String, String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(['&', '<']) {
        out.push_str(&rest[..i]);
        if rest.as_bytes()[i] == b'<' {
            return Err(bad("markup inside a key"));
        }
        let tail = &rest[i + 1..];
        let (entity, after) = tail
            .split_once(';')
            .filter(|(e, _)| e.len() <= 8)
            .ok_or_else(|| bad("entity not understood"))?;
        let ch = match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let code = if let Some(hex) = entity.strip_prefix("#x") {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    entity.strip_prefix('#').and_then(|d| d.parse().ok())
                };
                code.and_then(char::from_u32)
                    .filter(|c| !c.is_control())
                    .ok_or_else(|| bad("entity not understood"))?
            }
        };
        out.push(ch);
        rest = after;
    }
    out.push_str(rest);
    Ok(out)
}

/// `YYYY-MM-DDTHH:MM:SS[.fraction]Z` as Unix seconds; `None` for any other form (no offsets).
fn parse_utc(text: &str) -> Option<i64> {
    let text = text.strip_suffix('Z')?;
    let (whole, fraction) = match text.split_once('.') {
        Some((w, f)) => (w, Some(f)),
        None => (text, None),
    };
    if fraction.is_some_and(|f| f.is_empty() || !f.bytes().all(|c| c.is_ascii_digit())) {
        return None;
    }
    let shape = whole.as_bytes();
    let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if shape.len() != 19 || separators.iter().any(|&(at, c)| shape[at] != c) {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = whole.get(r)?;
        part.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| part.parse().ok())
            .flatten()
    };
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    // Days from the civil date (Howard Hinnant's algorithm), the inverse of `amz_dates`.
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

#[cfg(test)]
mod tests;
