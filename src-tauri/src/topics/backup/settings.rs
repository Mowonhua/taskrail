use super::{invalid, Result};
use serde_json::{json, Value};

const PREFERENCES: &[&str] = &[
    "locale",
    "theme",
    "themeId",
    "fontFamily",
    "fontSize",
    "contentWidth",
    "paragraphIndent",
    "autoCheckUpdates",
    "autoDownloadUpdates",
    "keepTransparentOnBlur",
    "sidebarView",
    "sidebarOpen",
    "headingAdd",
    "canvasPreview",
];
const FIELDS: &[&str] = &[
    "activeProjectId",
    "activeTopicId",
    "customThemes",
    "projectViews",
    "topicViews",
    "excludedProjectIds",
    "excludedTopicIds",
    "pinnedTopicIds",
    "topicOrder",
    "window",
];
const COLORS: &[&str] = &[
    "canvas",
    "sidebar",
    "surface",
    "ink",
    "muted",
    "line",
    "accent",
    "accent-soft",
    "hover",
    "danger",
    "code",
    "selection",
    "selection-ink",
];

fn safe_text(text: &str) -> bool {
    !text.contains(['\\', '\0']) && !text.starts_with('/') && !text.contains(":/")
}

fn scalars(value: &Value, keys: &[&str]) -> Value {
    let mut selected = json!({});
    for &key in keys {
        if let Some(item) = value.get(key) {
            if item.is_boolean() || item.is_number() || item.as_str().is_some_and(safe_text) {
                selected[key] = item.clone();
            }
        }
    }
    selected
}

fn strings(value: &Value) -> Result<Value> {
    Ok(Value::Array(
        value
            .as_array()
            .ok_or_else(invalid)?
            .iter()
            .filter(|v| v.as_str().is_some_and(safe_text))
            .cloned()
            .collect(),
    ))
}

fn views(value: &Value) -> Result<Value> {
    let mut selected = json!({});
    for (id, view) in value.as_object().ok_or_else(invalid)? {
        if !safe_text(id) {
            continue;
        }
        let mut entry = scalars(view, &["mode", "sourceView", "cursor", "scrollTop"]);
        for key in ["folded", "expandedCompletedGroups"] {
            if let Some(items) = view.get(key) {
                entry[key] = strings(items)?;
            }
        }
        if let Some(origin) = view.get("sourceReturn") {
            entry["sourceReturn"] = scalars(origin, &["cursor", "anchor", "scrollTop", "offset"]);
        }
        selected[id] = entry;
    }
    Ok(selected)
}

const APPEARANCE: &[&str] = &[
    "scrollbar-track",
    "scrollbar-thumb",
    "scrollbar-thumb-hover",
    "scrollbar-thumb-active",
    "scrollbar-radius",
    "scrollbar-thumb-shadow",
    "scrollbar-track-shadow",
    "window-material",
    "window-background",
    "surface-sheen-start",
    "surface-sheen-middle",
    "surface-sheen-end",
    "surface-reflection",
    "surface-saturation",
    "surface-contrast",
    "surface-brightness",
    "sidebar-shadow",
    "workspace-shadow",
    "floating-border-top",
    "floating-border-right",
    "floating-border-bottom",
    "floating-border-left",
    "floating-radius-top-left",
    "floating-radius-top-right",
    "floating-radius-bottom-right",
    "floating-radius-bottom-left",
    "control-sheen-start",
    "control-sheen-end",
    "control-hover-background",
    "control-hover-shadow",
    "control-hover-lift",
    "control-blur",
    "field-background",
    "backdrop-background",
    "sidebar-background",
    "floating-background",
    "menu-background",
    "sidebar-blur",
    "floating-blur",
    "control-shadow",
    "control-pressed-shadow",
    "field-shadow",
    "nav-active-shadow",
    "tabs-shadow",
    "tab-active-shadow",
    "floating-shadow",
    "task-checkbox-shadow",
    "task-checkbox-checked-shadow",
    "task-checkbox-border",
    "task-checkbox-checked-background",
    "task-checkbox-checked-color",
    "task-checkbox-checked-mark",
    "task-checkbox-checked-mark-size",
    "task-checkbox-checked-mark-width",
    "task-checkbox-checked-mark-height",
    "task-checkbox-checked-mark-radius",
    "task-checkbox-checked-mark-background",
    "task-checkbox-checked-mark-shadow",
    "control-radius",
    "field-radius",
    "nav-radius",
    "tabs-radius",
    "tab-radius",
    "floating-radius",
    "tabs-padding",
    "tabs-gap",
    "tab-active-weight",
    "control-background",
    "control-border",
    "field-border",
    "nav-active-background",
    "tabs-background",
    "tab-active-background",
    "divider-color",
    "floating-border",
];

fn theme(value: &Value) -> Result<Value> {
    let mut selected = scalars(value, &["version", "id", "name", "monochrome", "corners"]);
    if selected["version"] != 1 || !selected["id"].is_string() || !selected["name"].is_string() {
        return Err(invalid());
    }
    for mode in ["light", "dark"] {
        selected[mode] = scalars(&value[mode], COLORS);
        if COLORS.iter().any(|key| !selected[mode][*key].is_string()) {
            return Err(invalid());
        }
        if let Some(appearance) = value.get("appearance") {
            selected["appearance"][mode] = scalars(&appearance[mode], APPEARANCE);
        }
    }
    Ok(selected)
}

// 备份与恢复共用字段投影，不携带项目文件关联、服务连接或凭证。
pub(super) fn project(source: Option<&Value>) -> Result<Value> {
    let mut out = json!({});
    let Some(source) = source else { return Ok(out) };
    if !source.is_object() {
        return Err(invalid());
    }
    if let Some(prefs) = source.get("preferences") {
        out["preferences"] = scalars(prefs, PREFERENCES);
    }
    for &key in FIELDS {
        let Some(value) = source.get(key) else {
            continue;
        };
        out[key] = match key {
            "activeProjectId" | "activeTopicId"
                if value.is_null() || value.as_str().is_some_and(safe_text) =>
            {
                value.clone()
            }
            "activeProjectId" | "activeTopicId" => continue,
            "window" => scalars(value, &["x", "y", "width", "height", "maximized"]),
            "customThemes" => Value::Array(
                value
                    .as_array()
                    .ok_or_else(invalid)?
                    .iter()
                    .map(theme)
                    .collect::<Result<_>>()?,
            ),
            "projectViews" | "topicViews" => views(value)?,
            _ => strings(value)?,
        };
    }
    Ok(out)
}

pub(super) fn merge(current: Option<&Value>, snapshot: Value) -> Result<Option<Value>> {
    if current.is_none() && snapshot == json!({}) {
        return Ok(None);
    }
    let mut merged = current.cloned().unwrap_or_else(|| json!({"projects": []}));
    let fields = merged.as_object_mut().ok_or_else(invalid)?;
    for key in FIELDS {
        fields.remove(*key);
    }
    let mut snapshot = snapshot.as_object().ok_or_else(invalid)?.clone();
    let preferences = snapshot.remove("preferences");
    if preferences.is_some() || fields.contains_key("preferences") {
        let prefs = fields
            .entry("preferences")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(invalid)?;
        for key in PREFERENCES {
            prefs.remove(*key);
        }
        if let Some(prefs_from_backup) = preferences {
            prefs.extend(prefs_from_backup.as_object().ok_or_else(invalid)?.clone());
        }
    }
    fields.extend(snapshot);
    Ok(Some(merged))
}
