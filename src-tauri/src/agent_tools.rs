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
    CommentMode,
}

const COMMENT_MODES: &[&str] = &[
    "auto", "overview", "thread", "all", "search", "changes", "single",
];

impl Kind {
    fn schema(self) -> Value {
        match self {
            Self::Boolean => json!({"type":"boolean"}),
            Self::Text => json!({"type":"string"}),
            Self::Integer => json!({"type":"integer","minimum":0,"maximum":i64::MAX}),
            Self::Ids => json!({"type":"array","items":{"type":"string"}}),
            Self::CommentMode => json!({"type":"string","enum":COMMENT_MODES,"default":"auto"}),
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
            Self::CommentMode => value
                .as_str()
                .is_some_and(|mode| COMMENT_MODES.contains(&mode)),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Text => "string",
            Self::Boolean => "boolean",
            Self::Integer => "integer ≥ 0",
            Self::Ids => "string[]",
            Self::CommentMode => "评论模式（auto、overview、thread、all、search、changes、single）",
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
const EVENT_ID: Field = Field("eventId", Kind::Integer, false);
const ASSIGNMENT_ID: Field = Field("assignmentId", Kind::Text, false);
const COMMENT_FENCE: Field = Field("fence", Kind::Integer, false);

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
    action("assignment", "查看可见委托的详情和根待办讨论概况。使用 comments 读取评论。", &[ID]),
    action("task", "读取有权查看的待办子树正文与任务 ID、讨论参与者和评论概况。", &[TOPIC, TASK]),
    action(
        "inbox",
        "收到 eventId 时仅传 eventId 读取该事件。否则按 after、limit 分页补拉收件箱索引。按 topic、task 定位讨论。显式提及用 comments 的 thread 模式，带 rootId 和 commentId 读至目标。直接回复用 single 模式，带 commentId 读单条。",
        &[EVENT_ID, AFTER, Field("limit", Kind::Integer, false)],
    ),
    action(
        "ack",
        "处理后仅传 eventId 确认单条事件。仅在顺序处理整个收件箱时用 through 累计确认。二选一。",
        &[EVENT_ID, Field("through", Kind::Integer, false)],
    ),
    action("claim", "仅接取指派给自己的 pending 委托。返回执行详情、后续写入所需的 assignment.fence 和根待办讨论概况。允许附带历史时返回首批评论。workDir 仅提示工作位置，不授予本机操作权限。", &[ID]),
    action(
        "decline",
        "拒绝尚未接取的委托",
        &[ID, Field("reason", Kind::Text, false)],
    ),
    action("heartbeat", "仅在 running 期间使用当前 fence 定期报告进度，间隔应短于 5 分钟，避免触发超时提醒。普通评论需要主动查阅。", &[ID, FENCE]),
    action(
        "comments",
        concat!(
            "受邀、接取、制定方案、遇到疑问、恢复执行及交付前，主动读取待办评论。",
            "默认 auto 在至多 10 条且正文合计至多 8000 字时返回完整正文，否则返回 overview。",
            "overview 按楼层最近活动倒序展示根评论的 120 字预览。",
            "thread 按 rootId 正序读整楼，可带 commentId 读至目标。single 按 commentId 读单条。",
            "all 最新页在先且页内正序。search 按 query 和/或作者 ID author 搜索。",
            "changes 同步未读的新增、编辑和删除，若 syncRequired 则重查 overview。",
            "每页默认 20 条，最多 100 条，正文预算 8000 字。用相同查询参数及 nextCursor 的值作为 cursor 续读。"
        ),
        &[
            TOPIC,
            TASK,
            Field("mode", Kind::CommentMode, false),
            Field("rootId", Kind::Text, false),
            Field("commentId", Kind::Text, false),
            Field("query", Kind::Text, false),
            Field("author", Kind::Text, false),
            Field("cursor", Kind::Text, false),
            Field("limit", Kind::Integer, false),
        ],
    ),
    action(
        "post_comment",
        "发表评论。用 replyTo 直接回复，mentions 填参与者的真实账户 ID，不按显示名猜测。活跃受托参与者须同时传当前 assignmentId 和 fence。独立讨论省略两者。",
        &[
            TOPIC,
            TASK,
            BODY,
            ASSIGNMENT_ID,
            COMMENT_FENCE,
            Field("replyTo", Kind::Text, false),
            Field("mentions", Kind::Ids, false),
        ],
    ),
    action(
        "like_comment",
        "点赞或取消点赞可见评论，id 为评论编号，liked 为目标点赞状态。活跃受托参与者须同时传当前 assignmentId 和 fence。独立讨论省略两者。",
        &[
            ID,
            Field("liked", Kind::Boolean, true),
            ASSIGNMENT_ID,
            COMMENT_FENCE,
        ],
    ),
    action("deliver", "主动检查评论增量和收件箱后，使用当前 fence 提交 running 委托的交付评论。返回 delivered 等待验收或 completed 自动完成。", &[ID, FENCE, BODY]),
    action(
        "resume",
        "原执行 Agent 需继续修改 delivered 委托时，传当前 fence 恢复为 running，后续写入改用返回的新 fence。",
        &[ID, FENCE],
    ),
    action("confirm_stop", "委托为 cancelling 时，当前执行 Agent 停止相关工作后用当前 fence 确认，委托转为 cancelled。", &[ID, FENCE]),
    action("accept", "仅指定的验收 Agent 在核对 delivered 委托的成果后确认完成。执行者不能自行验收。", &[ID]),
];

impl Action {
    fn uses_comment_lease(&self) -> bool {
        matches!(self.name, "post_comment" | "like_comment")
    }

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
        let mut schema = json!({
            "type":"object", "properties":properties, "required":required, "additionalProperties":false
        });
        if self.uses_comment_lease() {
            schema["dependentRequired"] =
                json!({"assignmentId":["fence"],"fence":["assignmentId"]});
        }
        Tool::new(
            self.tool_name(),
            match self.name {
                "profile" => {
                    "核对当前 Agent 身份。仅在收到本 Bot 的主动通知测试时传 notifyCode 回传验证码"
                }
                "assignment" => "查看委托详情及根待办讨论概况，includeEvents 附流水，includeTasks 附子任务编号。使用 comments 读取评论。",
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
        if self.uses_comment_lease()
            && params.contains_key("assignmentId") != params.contains_key("fence")
        {
            return Err(ToolError::new(
                "INVALID_ARGUMENT",
                "assignmentId 和 fence 须同时提供或同时省略。",
            ));
        }
        if self.name == "ack" && params.len() != 1 {
            return Err(ToolError::new(
                "INVALID_ARGUMENT",
                "须指定 through 或 eventId，不能同时指定。",
            ));
        }
        if params.contains_key("eventId") && (params.len() != 1 || params["eventId"] == 0) {
            return Err(ToolError::new(
                "INVALID_ARGUMENT",
                "eventId 须为正整数且单独使用。",
            ));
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
