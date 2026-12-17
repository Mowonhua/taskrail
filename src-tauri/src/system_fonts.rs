use std::sync::Mutex;

/// 会话内字体列表缓存；字体安装状态在应用运行期视为不变。
static FAMILIES_CACHE: Mutex<Option<Vec<String>>> = Mutex::new(None);

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(cached_families)
        .await
        .map_err(|error| format!("无法枚举系统字体：{error}"))?
}

fn cached_families() -> Result<Vec<String>, String> {
    let mut cache = FAMILIES_CACHE
        .lock()
        .map_err(|_| "系统字体缓存不可用。".to_owned())?;
    if let Some(families) = cache.as_ref() {
        return Ok(families.clone());
    }
    let families = enumerate_families()?;
    *cache = Some(families.clone());
    Ok(families)
}

/// 输出说明：同一字体族的多个字形变体只产生一项；名称取该字体的英文名（fontdb 保证首个族名为英文美国），跨平台展示一致。
fn enumerate_families() -> Result<Vec<String>, String> {
    let mut database = fontdb::Database::new();
    database.load_system_fonts();
    if database.is_empty() {
        return Err("未在系统中找到任何字体。".to_owned());
    }
    let mut seen = std::collections::HashSet::new();
    let mut families = Vec::new();
    for face in database.faces() {
        let Some((name, _)) = face.families.first() else {
            continue;
        };
        if name.is_empty() || !seen.insert(name.to_lowercase()) {
            continue;
        }
        families.push(name.clone());
    }
    families.sort_by_key(|left| left.to_lowercase());
    Ok(families)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enumerated_families_are_sorted_and_case_insensitively_unique() {
        let families = enumerate_families().expect("测试环境应能枚举系统字体");
        assert!(!families.is_empty(), "测试环境至少安装一个字体");
        let mut expected = families.iter().map(|name| name.to_lowercase()).collect::<Vec<_>>();
        expected.sort();
        expected.dedup();
        let actual = families.iter().map(|name| name.to_lowercase()).collect::<Vec<_>>();
        assert_eq!(actual, expected, "族名必须按小写字典序排序且不区分大小写去重");
    }

    #[test]
    fn cached_families_reuse_the_first_enumeration() {
        let first = cached_families().expect("首次枚举应成功");
        let second = cached_families().expect("缓存读取应成功");
        assert_eq!(first, second);
    }
}
