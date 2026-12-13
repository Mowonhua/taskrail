use super::backup::{Backup, LocalStore};
use super::{Result, TopicDocument, TopicError, TopicRepository, TopicSummary, LOCAL_ACTOR};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::sync::Arc;
use tauri::State;

type Store<'a> = State<'a, Result<Arc<LocalStore>>>;

async fn run<T: Send + 'static>(
    state: Store<'_>,
    operation: impl FnOnce(Arc<LocalStore>) -> Result<T> + Send + 'static,
) -> Result<T> {
    let store = state.inner().clone()?;
    tauri::async_runtime::spawn_blocking(move || operation(store))
        .await
        .map_err(TopicError::storage)?
}

async fn mutate<T: Send + 'static>(
    state: Store<'_>,
    operation: impl FnOnce(&TopicRepository) -> Result<T> + Send + 'static,
) -> Result<T> {
    run(state, move |store| {
        let result = store.mutate(operation)?;
        store.schedule();
        Ok(result)
    })
    .await
}

#[tauri::command]
pub(crate) async fn list_topic_backups(state: Store<'_>) -> Result<Vec<Backup>> {
    run(state, |store| store.list()).await
}

#[tauri::command]
pub(crate) async fn create_topic_backup(state: Store<'_>) -> Result<Backup> {
    run(state, |store| store.manual()).await
}

#[tauri::command]
pub(crate) async fn restore_topic_backup(state: Store<'_>, id: String) -> Result<()> {
    run(state, move |store| {
        store.restore(&id)?;
        store.repo.collab.notify();
        Ok(())
    })
    .await
}

pub(super) fn decode<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| TopicError::invalid("主题参数格式无效。"))
}

#[tauri::command]
pub(crate) async fn list_topics(state: Store<'_>) -> Result<Vec<TopicSummary>> {
    run(state, |store| {
        let topics = store.repo.list_topics(LOCAL_ACTOR)?;
        if !topics.is_empty() {
            store.schedule();
        }
        Ok(topics)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_topic(state: Store<'_>, id: String) -> Result<TopicDocument> {
    run(state, move |store| store.repo.read_topic(LOCAL_ACTOR, &id)).await
}

#[tauri::command]
pub(crate) async fn create_topic(state: Store<'_>, input: Value) -> Result<TopicDocument> {
    mutate(state, move |repo| {
        repo.create_topic(LOCAL_ACTOR, decode(input)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn save_topic(state: Store<'_>, input: Value) -> Result<TopicDocument> {
    mutate(state, move |repo| {
        repo.save_topic(LOCAL_ACTOR, decode(input)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn update_topic(state: Store<'_>, input: Value) -> Result<TopicSummary> {
    mutate(state, move |repo| {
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
    mutate(state, move |repo| {
        repo.delete_topic(LOCAL_ACTOR, &id, expected_revision)
    })
    .await
}
