use std::future::Future;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::task::JoinSet;
use tokio::time::timeout;

#[cfg(unix)]
#[path = "registration_ipc/unix.rs"]
mod transport;
#[cfg(windows)]
#[path = "registration_ipc/windows.rs"]
mod transport;

const MAX_FRAME_BYTES: usize = 256 * 1024;
const MAX_CONNECTIONS: usize = 16;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const HANDLER_TIMEOUT: Duration = Duration::from_secs(65);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(75);

pub(crate) async fn serve<F, Fut>(handler: F) -> io::Result<()>
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Value> + Send + 'static,
{
    serve_at(&transport::default_path()?, handler).await
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static TEST_ENDPOINT: std::path::PathBuf;
}

pub(crate) async fn request(request: Value) -> io::Result<Value> {
    #[cfg(test)]
    if let Ok(path) = TEST_ENDPOINT.try_with(Clone::clone) {
        return request_at(&path, request).await;
    }
    request_at(&transport::default_path()?, request).await
}

pub(crate) async fn serve_at<F, Fut>(path: &Path, handler: F) -> io::Result<()>
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Value> + Send + 'static,
{
    let mut listener = transport::Listener::bind(path)?;
    let handler = Arc::new(handler);
    let mut connections = JoinSet::new();

    loop {
        let mut stream = listener.accept().await?;
        while connections.try_join_next().is_some() {}
        if connections.len() >= MAX_CONNECTIONS {
            continue;
        }
        let handler = Arc::clone(&handler);
        connections.spawn(async move {
            let _ = serve_connection(&mut stream.io, handler.as_ref()).await;
        });
    }
}

pub(crate) async fn request_at(path: &Path, request: Value) -> io::Result<Value> {
    let frame = encode_frame(request)?;
    let mut stream = timeout(CONNECT_TIMEOUT, transport::connect(path)).await??;
    timeout(FRAME_TIMEOUT, write_frame(&mut stream.io, &frame)).await??;
    timeout(RESPONSE_TIMEOUT, read_frame(&mut stream.io)).await?
}

async fn serve_connection<F, Fut>(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    handler: &F,
) -> io::Result<()>
where
    F: Fn(Value) -> Fut,
    Fut: Future<Output = Value>,
{
    let request = timeout(FRAME_TIMEOUT, read_frame(&mut stream)).await??;
    let mut extra = [0];
    let response = tokio::select! {
        response = timeout(HANDLER_TIMEOUT, async { handler(request).await }) => response?,
        _ = stream.read(&mut extra) => return Err(io::ErrorKind::ConnectionAborted.into()),
    };
    let frame = encode_frame(response)?;

    timeout(FRAME_TIMEOUT, async {
        write_frame(&mut stream, &frame).await?;
        // Windows 丢弃尚未被客户端读取的管道数据。客户端读取响应后关闭连接。
        let _ = stream.read(&mut extra).await;
        Ok(())
    })
    .await?
}

async fn read_frame(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Value> {
    let length = stream.read_u32().await? as usize;
    if !(1..=MAX_FRAME_BYTES).contains(&length) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid registration IPC frame length",
        ));
    }
    let mut frame = vec![0; length];
    stream.read_exact(&mut frame).await?;
    serde_json::from_slice(&frame).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid registration IPC frame JSON",
        )
    })
}

async fn write_frame(stream: &mut (impl AsyncWrite + Unpin), frame: &[u8]) -> io::Result<()> {
    stream.write_u32(frame.len() as u32).await?;
    stream.write_all(frame).await?;
    stream.flush().await
}

fn encode_frame(value: Value) -> io::Result<Vec<u8>> {
    struct Frame(Vec<u8>);

    impl io::Write for Frame {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if bytes.len() > MAX_FRAME_BYTES - self.0.len() {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut frame = Frame(Vec::new());
    serde_json::to_writer(&mut frame, &value).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "could not encode registration IPC frame within its size limit",
        )
    })?;
    Ok(frame.0)
}

#[cfg(test)]
mod tests {
    use std::future::{pending, ready};

    use super::*;

    #[tokio::test]
    async fn exchanges_maximum_size_frames_over_an_in_memory_stream() {
        let (mut client, server) = tokio::io::duplex(1024);
        let original = Value::String("x".repeat(MAX_FRAME_BYTES - 2));
        let frame = encode_frame(original.clone()).unwrap();
        assert_eq!(frame.len(), MAX_FRAME_BYTES);

        let ((), result) = tokio::join!(
            async move {
                write_frame(&mut client, &frame).await.unwrap();
                assert_eq!(read_frame(&mut client).await.unwrap(), original);
            },
            serve_connection(server, &ready),
        );
        result.unwrap();
    }

    #[tokio::test]
    async fn rejects_oversized_and_invalid_frames_without_passing_them_to_the_handler() {
        let value = Value::String("x".repeat(MAX_FRAME_BYTES - 1));
        assert_eq!(
            encode_frame(value).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );

        for length in [0, MAX_FRAME_BYTES as u32 + 1, u32::MAX] {
            let (mut client, server) = tokio::io::duplex(16);
            client.write_u32(length).await.unwrap();
            let error = serve_connection(server, &|_| -> std::future::Ready<Value> {
                panic!("invalid frame reached the handler")
            })
            .await
            .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        }

        let (mut client, server) = tokio::io::duplex(16);
        write_frame(&mut client, b"invalid").await.unwrap();
        let error = serve_connection(server, &|_| -> std::future::Ready<Value> {
            panic!("invalid frame reached the handler")
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test(start_paused = true)]
    async fn times_out_partial_frames_and_stalled_handlers() {
        let (mut client, server) = tokio::io::duplex(16);
        client.write_u32(4).await.unwrap();
        let start = tokio::time::Instant::now();
        let error = serve_connection(server, &ready).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(start.elapsed() >= FRAME_TIMEOUT);

        let (mut client, server) = tokio::io::duplex(16);
        write_frame(&mut client, b"null").await.unwrap();
        let start = tokio::time::Instant::now();
        let error = serve_connection(server, &|_| pending::<Value>())
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(start.elapsed() >= HANDLER_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn releases_connections_on_client_disconnect_or_stalled_response_read() {
        let (mut client, server) = tokio::io::duplex(16);
        write_frame(&mut client, b"null").await.unwrap();
        drop(client);
        let error = serve_connection(server, &|_| pending::<Value>())
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::ConnectionAborted);

        let (mut client, server) = tokio::io::duplex(16);
        write_frame(&mut client, b"null").await.unwrap();
        let error = serve_connection(server, &|_| ready(Value::String("x".repeat(64))))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }
}
