use super::{Result, TopicDocument, TopicError, TopicRepository, TopicSummary, LOCAL_ACTOR};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tauri::State;

type Store<'a> = State<'a, Result<TopicRepository>>;

async fn run<T: Send + 'static>(
    state: Store<'_>,
    operation: impl FnOnce(TopicRepository) -> Result<T> + Send + 'static,
) -> Result<T> {
    let repository = state.inner().clone()?;
    tauri::async_runtime::spawn_blocking(move || operation(repository))
        .await
        .map_err(TopicError::storage)?
}

pub(super) fn decode<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| TopicError::invalid("主题参数格式无效。"))
}

#[tauri::command]
pub(crate) async fn list_topics(state: Store<'_>) -> Result<Vec<TopicSummary>> {
    run(state, |repo| repo.list_topics(LOCAL_ACTOR)).await
}

#[tauri::command]
pub(crate) async fn read_topic(state: Store<'_>, id: String) -> Result<TopicDocument> {
    run(state, move |repo| repo.read_topic(LOCAL_ACTOR, &id)).await
}

#[tauri::command]
pub(crate) async fn create_topic(state: Store<'_>, input: Value) -> Result<TopicDocument> {
    run(state, move |repo| {
        repo.create_topic(LOCAL_ACTOR, decode(input)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn save_topic(state: Store<'_>, input: Value) -> Result<TopicDocument> {
    run(state, move |repo| {
        repo.save_topic(LOCAL_ACTOR, decode(input)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn update_topic(state: Store<'_>, input: Value) -> Result<TopicSummary> {
    run(state, move |repo| {
        repo.update_topic(LOCAL_ACTOR, decode(input)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn delete_topic(
    state: Store<'_>,
    id: String,
    expected_revision: u64,
) -> Result<()> {
    run(state, move |repo| {
        repo.delete_topic(LOCAL_ACTOR, &id, expected_revision)
    })
    .await
}
