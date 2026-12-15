use rmcp::model::Tool;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct ToolError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl ToolError {
    pub(crate) fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub(crate) fn unauthorized() -> Self {
        Self::new("UNAUTHORIZED", "请提供有效的 Taskrail Agent 会话。")
    }

    pub(crate) fn forbidden() -> Self {
        Self::new("FORBIDDEN", "此入口仅接受 Agent 会话。")
    }
}

impl fmt::Display for ToolError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", json!(self))
    }
}

impl From<crate::topics::TopicError> for ToolError {
    fn from(error: crate::topics::TopicError) -> Self {
        Self::new(error.code, error.message)
    }
}

pub(crate) type ToolResult = Result<Value, ToolError>;

pub(crate) fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Clone, Copy)]
enum Kind {
    Text,
    Integer,
    Boolean,
    Ids,
}

impl Kind {
    fn schema(self) -> Value {
        match self {
            Self::Boolean => json!({"type":"boolean"}),
            Self::Text => json!({"type":"string"}),
            Self::Integer => json!({"type":"integer","minimum":0,"maximum":i64::MAX}),
            Self::Ids => json!({"type":"array","items":{"type":"string"}}),
        }
    }

    fn accepts(self, value: &Value) -> bool {
        match self {
            Self::Text => value.is_string(),
            Self::Boolean => value.is_boolean(),
            Self::Integer => value.as_i64().is_some_and(|number| number >= 0),
            Self::Ids => value
                .as_array()
                .is_some_and(|ids| ids.iter().all(Value::is_string)),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Text => "string",
            Self::Boolean => "boolean",
            Self::Integer => "integer ≥ 0",
            Self::Ids => "string[]",
        }
    }
}

#[derive(Clone, Copy)]
struct Field(&'static str, Kind, bool);

const ID: Field = Field("id", Kind::Text, true);
const FENCE: Field = Field("fence", Kind::Integer, true);
const TOPIC: Field = Field("topic", Kind::Text, true);
const TASK: Field = Field("task", Kind::Text, true);
const BODY: Field = Field("body", Kind::Text, true);
const AFTER: Field = Field("after", Kind::Integer, false);

pub(crate) struct Action {
    pub(crate) name: &'static str,
    pub(crate) description: &'static str,
    fields: &'static [Field],
}

const fn action(name: &'static str, description: &'static str, fields: &'static [Field]) -> Action {
    Action {
        name,
        description,
        fields,
    }
}

pub(crate) static PAIR: Action = action(
    "pair",
    "仅首次绑定时使用接入指引中的服务根地址、一次性配对码和可选 HTTPS 证书；配对成功后核对 taskrail_profile。",
    &[Field("url", Kind::Text, true), Field("code", Kind::Text, true), Field("certificate", Kind::Text, false)],
);

pub(crate) static ACTIONS: &[Action] = &[
    action("profile", "查看当前 Agent 身份", &[]),
    action(
        "assignments",
        "列出当前会话可见的委托",
        &[Field("topic", Kind::Text, false), AFTER],
    ),
    action("assignment", "查看可见委托的详情与事件", &[ID]),
    action(
        "inbox",
        "按事件编号补拉收件箱",
        &[AFTER, Field("limit", Kind::Integer, false)],
    ),
    action(
        "ack",
        "确认截至指定编号的已处理事件",
        &[Field("through", Kind::Integer, true)],
    ),
    action("claim", "接取定向委托并获取内容与执行代数 fence", &[ID]),
    action(
        "decline",
        "拒绝尚未接取的委托",
        &[ID, Field("reason", Kind::Text, false)],
    ),
    action("heartbeat", "报告当前代委托仍在执行", &[ID, FENCE]),
    action(
        "comments",
        "读取受托待办中本身份获准查看的评论",
        &[TOPIC, TASK],
    ),
    action(
        "post_comment",
        "发表评论，可用 replyTo 直接回复并以 mentions 指定主体 ID",
        &[
            TOPIC,
            TASK,
            BODY,
            Field("assignmentId", Kind::Text, true),
            FENCE,
            Field("replyTo", Kind::Text, false),
            Field("mentions", Kind::Ids, false),
        ],
    ),
    action(
        "like_comment",
        "点赞或取消点赞可见评论，id 为评论编号，liked 为目标点赞状态",
        &[
            ID,
            Field("liked", Kind::Boolean, true),
            Field("assignmentId", Kind::Text, true),
            FENCE,
        ],
    ),
    action("deliver", "提交当前代委托的交付评论", &[ID, FENCE, BODY]),
    action(
        "resume",
        "原执行 Agent 明确恢复修改已交付的委托",
        &[ID, FENCE],
    ),
    action("confirm_stop", "当前执行 Agent 确认已停止", &[ID, FENCE]),
    action("accept", "指定的验收 Agent 确认委托完成", &[ID]),
];

impl Action {
    pub(crate) fn tool_name(&self) -> String {
        format!("taskrail_{}", self.name)
    }

    pub(crate) fn parameters_help(&self) -> String {
        if self.fields.is_empty() {
            return "此命令无需参数。".into();
        }
        self.fields
            .iter()
            .map(|Field(name, kind, required)| {
                let presence = if *required { "必填" } else { "可选" };
                format!("{name}  {}  {presence}", kind.name())
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub(crate) fn tool(&self) -> Tool {
        let mut properties: Map<_, _> = self
            .fields
            .iter()
            .map(|Field(name, kind, _)| ((*name).into(), kind.schema()))
            .collect();
        properties.insert("textOnly".into(), json!({"type":"boolean"}));
        if self.name == "profile" {
            properties.insert(
                "notifyCode".into(),
                json!({"type":"string","format":"uuid"}),
            );
        }
        if self.name == "assignment" {
            for option in ["includeEvents", "includeTasks"] {
                properties.insert(option.into(), json!({"type":"boolean"}));
            }
        }
        let required: Vec<_> = self
            .fields
            .iter()
            .filter_map(|Field(name, _, required)| required.then_some(name))
            .collect();
        let schema = json!({
            "type":"object", "properties":properties, "required":required, "additionalProperties":false
        });
        Tool::new(
            self.tool_name(),
            match self.name {
                "profile" => {
                    "核对当前 Agent 身份。仅在收到本 Bot 的主动通知测试时传 notifyCode 回传验证码"
                }
                "claim" => "接取并返回执行详情与 assignment.fence，无需再查 assignment",
                "assignment" => "查看委托，includeEvents 附流水，includeTasks 附子任务编号",
                "inbox" => "按 id 补拉事件索引，有 commentId 时按 assignmentId 查委托详情",
                _ => self.description,
            },
            schema.as_object().expect("工具参数是 JSON 对象").clone(),
        )
    }

    pub(crate) fn request(&self, params: Map<String, Value>) -> ToolResult {
        if params
            .keys()
            .any(|key| !self.fields.iter().any(|field| key == field.0))
        {
            return Err(ToolError::new("INVALID_ARGUMENT", "含未知参数。"));
        }
        for Field(name, kind, required) in self.fields {
            if !match params.get(*name) {
                Some(value) => kind.accepts(value),
                None => !*required,
            } {
                return Err(ToolError::new(
                    "INVALID_ARGUMENT",
                    &format!("参数 {name} 应为 {}。", kind.name()),
                ));
            }
        }
        Ok(json!({"action":self.name,"params":params}))
    }
}

pub(crate) fn redact_secret(value: &mut Value, token: &str) {
    match value {
        Value::String(text) if text.contains(token) => *text = text.replace(token, "[已隐藏]"),
        Value::Array(items) => items.iter_mut().for_each(|item| redact_secret(item, token)),
        Value::Object(fields) => {
            for (mut key, mut item) in std::mem::take(fields) {
                if key.contains(token) {
                    key = key.replace(token, "[已隐藏]");
                }
                redact_secret(&mut item, token);
                fields.insert(key, item);
            }
        }
        _ => {}
    }
}
