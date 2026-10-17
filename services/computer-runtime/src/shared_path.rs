//! Path rules of the shared folder: a port of `packages/db/src/shared-path.ts`. Both suites read
//! `packages/db/src/shared-path-vectors.json`, so the two implementations cannot drift.

use std::fmt;

use unicode_normalization::UnicodeNormalization;

/// Longest accepted path, in UTF-8 bytes (matches the CHECK on `computer.shared_file.path`).
pub const MAX_PATH_BYTES: usize = 1024;
/// Longest single path segment, in UTF-8 bytes.
pub const MAX_SEGMENT_BYTES: usize = 255;
/// Deepest accepted nesting (segments, file name included).
pub const MAX_DEPTH: usize = 32;

/// Why a shared path was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathError {
    /// The path is empty.
    Empty,
    /// The path starts with `/`.
    Absolute,
    /// The path ends with `/`.
    TrailingSlash,
    /// Two `/` in a row.
    EmptySegment,
    /// A `.` or `..` segment.
    DotSegment,
    /// The path contains a backslash.
    Backslash,
    /// The path contains a control character.
    ControlCharacter,
    /// A segment exceeds [`MAX_SEGMENT_BYTES`].
    SegmentTooLong,
    /// The path exceeds [`MAX_PATH_BYTES`].
    PathTooLong,
    /// The path has more than [`MAX_DEPTH`] segments.
    TooDeep,
}

impl PathError {
    /// The code shared with the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::Absolute => "absolute",
            Self::TrailingSlash => "trailing_slash",
            Self::EmptySegment => "empty_segment",
            Self::DotSegment => "dot_segment",
            Self::Backslash => "backslash",
            Self::ControlCharacter => "control_character",
            Self::SegmentTooLong => "segment_too_long",
            Self::PathTooLong => "path_too_long",
            Self::TooDeep => "too_deep",
        }
    }
}

impl fmt::Display for PathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for PathError {}

fn check_segment(segment: &str) -> Result<(), PathError> {
    if segment.is_empty() {
        return Err(PathError::EmptySegment);
    }
    if segment == "." || segment == ".." {
        return Err(PathError::DotSegment);
    }
    if segment.len() > MAX_SEGMENT_BYTES {
        return Err(PathError::SegmentTooLong);
    }
    Ok(())
}

fn check_whole(path: &str) -> Result<(), PathError> {
    if path.is_empty() {
        return Err(PathError::Empty);
    }
    if path.contains('\\') {
        return Err(PathError::Backslash);
    }
    // `char::is_control` is exactly U+0000..U+001F and U+007F..U+009F.
    if path.chars().any(char::is_control) {
        return Err(PathError::ControlCharacter);
    }
    if path.starts_with('/') {
        return Err(PathError::Absolute);
    }
    if path.ends_with('/') {
        return Err(PathError::TrailingSlash);
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(PathError::PathTooLong);
    }
    Ok(())
}

/// Validates and canonicalises a path inside the shared folder: NFC-normalised, relative,
/// `/`-separated with no empty, `.` or `..` segments, no backslashes or control characters, at
/// most 1024 bytes, 255 bytes per segment and 32 segments.
pub fn normalize(input: &str) -> Result<String, PathError> {
    let path: String = input.nfc().collect();
    check_whole(&path)?;
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() > MAX_DEPTH {
        return Err(PathError::TooDeep);
    }
    segments.iter().try_for_each(|s| check_segment(s))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn vectors() -> Value {
        serde_json::from_str(include_str!(
            "../../../packages/db/src/shared-path-vectors.json"
        ))
        .unwrap()
    }

    fn s(v: &Value) -> &str {
        v.as_str().unwrap()
    }

    #[test]
    fn limits_match_the_shared_vectors() {
        let l = &vectors()["limits"];
        assert_eq!(l["maxPathBytes"], MAX_PATH_BYTES);
        assert_eq!(l["maxSegmentBytes"], MAX_SEGMENT_BYTES);
        assert_eq!(l["maxDepth"], MAX_DEPTH);
    }

    #[test]
    fn accepted_paths_normalise_as_in_typescript() {
        let v = vectors();
        let cases = v["accept"].as_array().unwrap();
        assert_ne!(cases.len(), 0);
        for c in cases {
            assert_eq!(normalize(s(&c["input"])).unwrap(), s(&c["expected"]));
        }
    }

    #[test]
    fn rejected_paths_carry_the_same_codes_as_typescript() {
        let v = vectors();
        let cases = v["reject"].as_array().unwrap();
        assert_ne!(cases.len(), 0);
        for c in cases {
            let err = normalize(s(&c["input"])).unwrap_err();
            assert_eq!(err.code(), s(&c["code"]), "{:?}", c["input"]);
        }
    }

    #[test]
    fn built_paths_hit_the_same_limits_as_typescript() {
        let v = vectors();
        let cases = v["built"].as_array().unwrap();
        assert_ne!(cases.len(), 0);
        for c in cases {
            let input = c["segments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| s(&p[0]).repeat(usize::try_from(p[1].as_u64().unwrap()).unwrap()))
                .collect::<Vec<_>>()
                .join("/");
            let got = normalize(&input).map_or_else(PathError::code, |_| "ok");
            assert_eq!(got, s(&c["expect"]), "{c}");
        }
    }
}
