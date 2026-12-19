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
    pub(crate) summary: &'static str,
    pub(crate) description: &'static str,
    fields: &'static [Field],
}

const fn action(name: &'static str, summary: &'static str, fields: &'static [Field]) -> Action {
    Action {
        name,
        summary,
        description: summary,
        fields,
    }
}

pub(crate) static PAIR: Action = action(
    "pair",
    "仅首次绑定时按接入指引传入服务根地址、一次性配对码和可选 HTTPS 证书。配对后核对 taskrail_profile。",
    &[
        Field("url", Kind::Text, true),
        Field("code", Kind::Text, true),
        Field("certificate", Kind::Text, false),
    ],
);

pub(crate) static ACTIONS: &[Action] = &[
    action("profile", "查看当前 Agent 身份", &[]),
    action("rename", "修改当前 Agent 自己的名称", &[Field("name", Kind::Text, true)]),
    action("assignments", "列出当前会话可见的委托", &[Field("topic", Kind::Text, false), AFTER]),
    action("assignment", "查看可见委托详情和讨论概况", &[ID, Field("image", Kind::Integer, false)])
        .describe("用 image 指定附件编号读取高清原图，CLI 请用看图工具打开 path。用 comments 读取评论。"),
    action("task", "读取待办子树正文、参与者和评论概况", &[TOPIC, TASK])
        .describe("读取可见待办子树的正文、任务 ID、讨论参与者和评论概况。"),
    action(
        "inbox",
        "读取单条通知事件或分页拉取收件箱",
        &[EVENT_ID, AFTER, Field("limit", Kind::Integer, false)],
    )
    .describe("仅传 eventId 读取单条事件，或按 after 和 limit 分页读取收件箱，两种方式互斥。用返回的 topic 和 task 定位讨论。"),
    action("ack", "确认已处理的收件箱事件", &[EVENT_ID, Field("through", Kind::Integer, false)])
        .describe("处理后传 eventId 确认单条事件。顺序处理整个收件箱时才传 through 累计确认，两者二选一。"),
    action("claim", "接取指派给自己的委托", &[ID])
        .describe("图片按正文编号返回，CLI 请用看图工具打开 path，deferred 图片可用 assignment 的 image 编号读取，unavailable 表示图片缺失。仅接取指派给自己的 pending 委托，返回详情、后续写入用的 assignment.fence 和根待办讨论概况。允许附带历史时返回首批评论。workDir 仅提示目录，不授予本机操作权限。"),
    action("decline", "拒绝尚未接取的委托", &[ID, Field("reason", Kind::Text, false)]),
    action("heartbeat", "上报执行中委托的心跳", &[ID, FENCE])
        .describe("仅在 running 期间用当前 fence 定期上报心跳，间隔应短于 5 分钟，避免触发超时提醒。"),
    action(
        "comments",
        "按模式读取或搜索待办评论",
        &[
            TOPIC,
            TASK,
            Field("mode", Kind::CommentMode, false),
            Field("rootId", Kind::Text, false),
            Field("commentId", Kind::Text, false),
            Field("image", Kind::Integer, false),
            Field("query", Kind::Text, false),
            Field("author", Kind::Text, false),
            Field("cursor", Kind::Text, false),
            Field("limit", Kind::Integer, false),
        ],
    )
    .describe(concat!(
        "按 mode 读取待办评论。用 commentId 和 image 图号读取评论原图，CLI 使用看图工具打开 path。续读时保留查询参数，将 nextCursor 填入 cursor。\n",
        "auto：默认模式，自动选择 all 或 overview。\n",
        "overview：返回各楼层概况。\n",
        "thread：按 rootId 读取整楼，收到提及时带 commentId 读至目标。\n",
        "single：按 commentId 读取单条，用于查看直接回复。\n",
        "all：分页读取全部评论。\n",
        "search：按 query、作者 ID author 或两者组合搜索。\n",
        "changes：同步未读新增、编辑和删除，遇到 syncRequired 时重查 overview。",
    )),
    action(
        "post_comment",
        "发表或回复待办评论",
        &[
            TOPIC,
            TASK,
            BODY,
            ASSIGNMENT_ID,
            COMMENT_FENCE,
            Field("replyTo", Kind::Text, false),
            Field("mentions", Kind::Ids, false),
        ],
    )
    .describe("发表评论，用 replyTo 直接回复。mentions 填参与者的真实账户 ID，不按显示名猜测。活跃受托时应同时传当前 assignmentId 和 fence，独立讨论时省略两者。"),
    action(
        "like_comment",
        "点赞或取消点赞可见评论",
        &[
            ID,
            Field("liked", Kind::Boolean, true),
            ASSIGNMENT_ID,
            COMMENT_FENCE,
        ],
    )
    .describe("点赞或取消点赞可见评论，id 为评论 ID，liked 为目标状态。活跃受托时应同时传当前 assignmentId 和 fence，独立讨论时省略两者。"),
    action("deliver", "提交执行中委托的交付评论", &[ID, FENCE, BODY])
        .describe("检查评论增量和收件箱后，用当前 fence 提交 running 委托的交付评论。返回 delivered 等待验收或 completed 自动完成。"),
    action("resume", "恢复已交付委托并继续执行", &[ID, FENCE])
        .describe("原执行 Agent 继续修改 delivered 委托时，传当前 fence 恢复为 running，后续写入改用返回的新 fence。"),
    action("confirm_stop", "确认委托已停止执行", &[ID, FENCE])
        .describe("委托为 cancelling 时，执行 Agent 先停止当前委托的工作，再传当前 fence 确认。委托转为 cancelled。"),
    action("accept", "验收已交付委托并确认完成", &[ID])
        .describe("仅指定的验收 Agent 核对 delivered 委托成果后可确认完成。执行者不能自行验收。"),
];

impl Action {
    const fn describe(mut self, description: &'static str) -> Self {
        self.description = description;
        self
    }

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
        let mut parameters = self
            .fields
            .iter()
            .map(|Field(name, kind, required)| {
                let presence = if *required { "必填" } else { "可选" };
                format!("{name}  {}  {presence}", kind.name())
            })
            .collect::<Vec<_>>()
            .join("\n");
        if self.name == "comments" {
            parameters.push_str(concat!(
                "\n\n",
                "auto 在评论不超过 10 条且正文合计不超过 8000 字时选用 all，否则选用 overview。\n",
                "overview 按楼层最近活动倒序排列，每条根评论最多预览 120 字。\n",
                "thread 按时间正序返回整楼评论，all 最新页在先且页内正序。\n",
                "每页默认返回 20 条，上限 100 条，正文预算为 8000 字。",
            ));
        }
        parameters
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
                "profile" => "核对当前 Agent 身份。仅本 Bot 收到主动通知测试时传 notifyCode 验证。",
                "assignment" => "查看委托详情和根待办讨论概况。includeEvents 返回流水，includeTasks 返回子任务 ID。传 image 编号读取指定原图，包括 deferred 图片。unavailable 表示图片缺失。用 taskrail_comments 读取评论。",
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
