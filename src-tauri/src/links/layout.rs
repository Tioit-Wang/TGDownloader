use super::*;
use time::OffsetDateTime;

pub(super) const LEGACY: &str = "{group}/{file}";
fn valid_part(s: &str) -> bool {
    let stem = s
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "AUX" | "PRN" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix)
            .is_some_and(|suffix| suffix.chars().count() == 1 && "0123456789¹²³".contains(suffix))
    });
    !device
        && !s.is_empty()
        && !s.ends_with(['.', ' '])
        && !s.to_ascii_lowercase().starts_with(".tdl-")
        && s.encode_utf16().count() <= 120
        && s.chars().all(|c| c.is_alphanumeric() || "-_ .".contains(c))
}
fn render(template: &str, group: &str, kind: &str, month: &str, file: &str) -> Result<String> {
    if template.len() > 240
        || template.split('/').count() > 8
        || !template.contains("{group}")
        || !template.ends_with("{file}")
        || template.matches("{file}").count() != 1
    {
        return Err("模板必须包含 {group} 并以唯一的 {file} 结尾，最多 8 层");
    }
    let path = template
        .replace("{group}", group)
        .replace("{type}", kind)
        .replace("{month}", month)
        .replace("{file}", file);
    if path.encode_utf16().count() > 220 || !path.split('/').all(valid_part) {
        return Err("模板含无效字符、保留名、越界路径或路径过长");
    }
    Ok(path)
}
pub(super) fn validate(template: &str) -> Result<()> {
    render(
        template,
        "-1000000000000",
        "video",
        "2026-01",
        "1_document_2.mp4",
    )
    .map(|_| ())
}
pub(super) fn apply(template: &str, m: &Value, mut row: Value) -> Result<Value> {
    let (group, file) = row["path"]
        .as_str()
        .and_then(|p| p.split_once('/'))
        .ok_or("缺少媒体路径")?;
    let kind = if file.ends_with(".jpg") || file.ends_with(".png") || file.ends_with(".webp") {
        "image"
    } else {
        "video"
    };
    let mut month = String::new();
    if template.contains("{month}") {
        let date = OffsetDateTime::from_unix_timestamp(m["date"].as_i64().ok_or("缺少消息日期")?)
            .map_err(|_| "消息日期无效")?;
        month = format!("{:04}-{:02}", date.year(), date.month() as u8);
    }
    let path = render(template, group, kind, &month, file)?;
    row["path"] = json!(path);
    row["layout"] = json!(template);
    Ok(row)
}
#[cfg(test)]
mod tests;
