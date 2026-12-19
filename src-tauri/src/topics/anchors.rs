use super::{validate_id, Result, TaskAnchor, TopicError};
use std::collections::HashSet;

#[derive(Debug)]
pub(super) struct Validated {
    pub json: String,
    pub archived: Vec<bool>,
}

pub(super) fn validate(text: &str, anchors: &[TaskAnchor]) -> Result<Validated> {
    let mut ids = HashSet::new();
    let mut archived = Vec::with_capacity(anchors.len());
    let mut ancestors: Vec<&TaskAnchor> = Vec::new();
    let mut supplied = anchors.iter();
    let invalid = || TopicError::invalid("待办锚点与正文中的位置或层级不一致。");
    for item in scan(text, |_| {}) {
        let Some(marker) = item.marker else { continue };
        let anchor = supplied.next().ok_or_else(invalid)?;
        validate_id(&anchor.id)?;
        while ancestors
            .last()
            .is_some_and(|parent| parent.to <= item.from)
        {
            ancestors.pop();
        }
        if (anchor.from, anchor.marker, anchor.to) != (item.from, marker, item.to)
            || anchor.parent_id.as_ref() != ancestors.last().map(|parent| &parent.id)
            || !ids.insert(&anchor.id)
        {
            return Err(invalid());
        }
        ancestors.push(anchor);
        archived.push(item.archived);
    }
    if supplied.next().is_some() {
        return Err(invalid());
    }
    Ok(Validated {
        json: serde_json::to_string(anchors).map_err(TopicError::storage)?,
        archived,
    })
}

struct Item {
    archived: bool,
    from: usize,
    marker: Option<usize>,
    to: usize,
}

enum Container {
    Quote,
    List {
        index: usize,
        indent: usize,
        ordered: bool,
    },
}

enum Block<'a> {
    Fence(&'a str),
    Math,
    Html(&'static str),
    HtmlUntilBlank,
}

// Lezer 的块级 HTML 遇空行才结束，标签同一行闭合也不提前结束。
const BLOCK_TAGS: &str = "address article aside base basefont blockquote body caption center col
    colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset
    h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol
    optgroup option p param section source summary table tbody td tfoot th thead title tr track ul";

impl<'a> Block<'a> {
    fn open(content: &'a str) -> Option<Self> {
        let ch = content.as_bytes().first()?;
        match ch {
            b'~' | b'`' => {
                let width = content.bytes().take_while(|b| b == ch).count();
                (width >= 3 && (*ch == b'~' || !content[width..].contains('`')))
                    .then_some(Self::Fence(&content[..width]))
            }
            b'$' if content.starts_with("$$") => Some(Self::Math),
            b'<' if content.starts_with("<!--") => Some(Self::Html("-->")),
            b'<' if content.starts_with("<?") => Some(Self::Html("?>")),
            b'<' if content.starts_with("<![CDATA[") => Some(Self::Html("]]>")),
            b'<' => {
                let tag = content[1..]
                    .split([' ', '\t', '>'])
                    .next()?
                    .trim_end_matches('/')
                    .to_ascii_lowercase();
                let tag_name = tag.trim_start_matches('/');
                match tag.as_str() {
                    "pre" => Some(Self::Html("</pre>")),
                    "script" => Some(Self::Html("</script>")),
                    "style" => Some(Self::Html("</style>")),
                    _ if BLOCK_TAGS
                        .split_ascii_whitespace()
                        .any(|name| name == tag_name) =>
                    {
                        Some(Self::HtmlUntilBlank)
                    }
                    _ if tag_name.starts_with(|c: char| c.is_ascii_alphabetic())
                        && tag_name
                            .bytes()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
                        && content
                            .trim_end()
                            .strip_suffix('>')
                            .is_some_and(|tag| !tag.contains('>')) =>
                    {
                        Some(Self::HtmlUntilBlank)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn closed(&self, content: &str, opening: bool, indent: usize) -> bool {
        match self {
            Self::Fence(fence) => {
                !opening
                    && indent < 4
                    && content.trim_end().starts_with(fence)
                    && content.trim_end().bytes().all(|b| b == fence.as_bytes()[0])
            }
            Self::Math if opening => {
                content.trim_end().len() > 3 && content.trim_end().ends_with("$$")
            }
            Self::Math => content.trim_end() == "$$",
            Self::HtmlUntilBlank => content.trim().is_empty(),
            Self::Html(end) => content.to_ascii_lowercase().contains(end),
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Prefix {
    pos: usize,
    column: usize,
}

impl Prefix {
    fn advance(mut self, line: &str, until: usize) -> Self {
        while self.pos < line.len() && self.column < until {
            self.column += if line.as_bytes()[self.pos] == b'\t' {
                4 - self.column % 4
            } else {
                1
            };
            self.pos += 1;
        }
        self
    }

    fn spaces(self, line: &str) -> Self {
        let mut cursor = self;
        while matches!(line.as_bytes().get(cursor.pos), Some(b' ' | b'\t' | b'\r')) {
            cursor = cursor.advance(line, cursor.column + 1);
        }
        cursor
    }

    fn quote(self, line: &str) -> Self {
        let gap = usize::from(matches!(
            line.as_bytes().get(self.pos + 1),
            Some(b' ' | b'\t')
        ));
        self.advance(line, self.column + 1 + gap)
    }
}

fn list_mark(content: &str) -> Option<usize> {
    let digits = content.bytes().take_while(u8::is_ascii_digit).count();
    let size = match (digits, content.as_bytes().get(digits)?) {
        (0, b'-' | b'+' | b'*') => 1,
        (1..=9, b'.' | b')') => digits + 1,
        _ => return None,
    };
    matches!(
        content.as_bytes().get(size),
        None | Some(b' ' | b'\t' | b'\r')
    )
    .then_some(size)
}

fn rule(content: &str) -> bool {
    let Some(ch @ (b'-' | b'*' | b'_')) = content.bytes().next() else {
        return false;
    };
    let mut count = 0;
    for b in content.bytes().filter(|c| !c.is_ascii_whitespace()) {
        if b != ch {
            return false;
        }
        count += 1;
    }
    count >= 3
}

fn heading(content: &str) -> bool {
    let width = content.bytes().take_while(|b| *b == b'#').count();
    (1..=6).contains(&width) && matches!(content.as_bytes().get(width), None | Some(b' '))
}

fn starts_list(content: &str, stack: &[Container]) -> bool {
    let Some(size) = list_mark(content) else {
        return false;
    };
    let ordered = size > 1;
    if stack
        .iter()
        .any(|entry| matches!(entry, Container::List { ordered: parent, .. } if ordered == *parent))
    {
        return true;
    }
    !content[size..].trim().is_empty()
        && (!ordered || content.starts_with("1.") || content.starts_with("1)"))
}

fn container_prefix(line: &str, stack: &[Container]) -> (Prefix, usize) {
    let mut base = Prefix::default();
    let mut depth = 0;
    for container in stack {
        let mark = base.spaces(line);
        match container {
            Container::Quote if line[mark.pos..].starts_with('>') => base = mark.quote(line),
            Container::List { indent, .. } if mark.column >= *indent || mark.pos == line.len() => {
                base = base.advance(line, *indent)
            }
            _ => break,
        }
        depth += 1;
    }
    (base, depth)
}

pub(super) fn visit_canvases(text: &str, visit: impl FnMut(&str)) {
    if text.contains("canvas") {
        scan(text, visit);
    }
}

fn scan(text: &str, mut canvas: impl FnMut(&str)) -> Vec<Item> {
    let mut archive = false;
    let mut marked = false;
    let mut after_archive_heading = false;
    let mut items: Vec<Item> = Vec::new();
    let mut stack: Vec<Container> = Vec::new();
    let mut block: Option<Block> = None;
    let mut paragraph = None;
    let mut start = 0;
    let mut end = 0;
    let mut canvas_start = None;
    let mut next_byte = 0;
    for line in text.split('\n') {
        if after_archive_heading {
            marked = line.trim_end_matches('\r') == "<!-- taskrail:archive -->";
            after_archive_heading = false;
        }
        let line_byte = next_byte;
        next_byte += line.len() + 1;
        let offset = start;
        let line_end = offset + line.encode_utf16().count();
        start = line_end + 1;
        let (mut base, depth) = container_prefix(line, &stack);
        let mark = base.spaces(line);
        let content = &line[mark.pos..];
        if depth == stack.len() {
            if let Some(open) = &block {
                if open.closed(content, false, mark.column - base.column) {
                    if let Some(from) = canvas_start.take() {
                        canvas(&text[from..line_byte]);
                    }
                    block = None;
                }
                if !line.trim().is_empty() || block.is_some() {
                    end = line_end;
                }
                continue;
            }
        }
        block = None;
        canvas_start = None;
        if line.trim_matches([' ', '\r', '\t']).is_empty() {
            paragraph = None;
            continue;
        }
        if let Some(first) = paragraph {
            let trimmed = content.trim_end();
            if mark.column - base.column >= 4 {
                end = line_end;
                continue;
            }
            let new_list = starts_list(content, &stack);
            if depth == stack.len()
                && !new_list
                && !trimmed.is_empty()
                && (trimmed.bytes().all(|b| b == b'=') || trimmed.bytes().all(|b| b == b'-'))
            {
                if let Some(Container::List { index, .. }) = stack.last() {
                    if items[*index].marker == Some(first) {
                        items[*index].marker = None;
                    }
                } else if stack.is_empty() && trimmed.starts_with('=') && !marked {
                    archive = false;
                }
                paragraph = None;
                end = line_end;
                continue;
            }
            if !content.is_empty()
                && !new_list
                && !heading(content)
                && !rule(content)
                && !content.starts_with('>')
                && Block::open(content).is_none()
            {
                end = line_end;
                continue;
            }
        }
        for closed in stack.drain(depth..) {
            if let Container::List { index, .. } = closed {
                items[index].to = end;
            }
        }
        end = line_end;
        paragraph = None;
        if stack.is_empty()
            && mark.column < 4
            && (content.starts_with("# ") || content.trim_end() == "#")
        {
            if content.trim_end() == "# 归档" {
                archive = true;
                after_archive_heading = true;
            } else if !marked {
                archive = false;
            }
        }
        loop {
            let mark = base.spaces(line);
            let content = &line[mark.pos..];
            let indent = mark.column - base.column;
            if content.is_empty() || indent >= 4 || rule(content) || heading(content) {
                break;
            }
            if content.starts_with('>') {
                stack.push(Container::Quote);
                base = mark.quote(line);
                continue;
            }
            if let Some(size) = list_mark(content) {
                let after = mark.advance(line, mark.column + size);
                let padding = after.spaces(line);
                let indent = if padding.column >= after.column + 5 || padding.pos == line.len() {
                    after.column + 1
                } else {
                    padding.column
                };
                stack.push(Container::List {
                    index: items.len(),
                    indent,
                    ordered: size > 1,
                });
                items.push(Item {
                    archived: false,
                    from: offset + base.pos,
                    marker: None,
                    to: end,
                });
                base = after.advance(line, indent);
                continue;
            }
            if let Some(open) = Block::open(content) {
                if let Block::Fence(fence) = &open {
                    if content[fence.len()..].trim() == "canvas" {
                        canvas_start = Some(next_byte);
                    }
                }
                if !open.closed(content, true, indent) {
                    block = Some(open);
                }
                break;
            }
            if let Some(Container::List { index, .. }) = stack.last() {
                if items[*index].marker.is_none()
                    && matches!(
                        content.as_bytes(),
                        [b'[', b' ' | b'x' | b'X', b']', b' ' | b'\t', ..]
                    )
                {
                    items[*index].marker = Some(offset + mark.pos);
                    items[*index].archived = archive && content.as_bytes()[1] != b' ';
                }
            }
            paragraph = Some(offset + mark.pos);
            break;
        }
    }
    for entry in stack {
        if let Container::List { index, .. } = entry {
            items[index].to = end;
        }
    }
    items
}
