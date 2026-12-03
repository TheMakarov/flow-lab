//! A tiny local static server so `cargo run` is all you need after building WASM.
use std::{
    io::{Read, Write},
    net::TcpListener,
    path::PathBuf,
};
fn main() -> std::io::Result<()> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("dist");
    let port = std::env::var("FLOW_LAB_PORT").unwrap_or_else(|_| "8787".into());
    let listener = TcpListener::bind(format!("127.0.0.1:{port}"))?;
    println!("Flow Lab is ready at http://127.0.0.1:{port}");
    for stream in listener.incoming() {
        let mut stream = stream?;
        let mut buffer = [0; 4096];
        let size = stream.read(&mut buffer)?;
        let request = String::from_utf8_lossy(&buffer[..size]);
        let raw = request
            .split_whitespace()
            .nth(1)
            .unwrap_or("/")
            .split('?')
            .next()
            .unwrap_or("/");
        let path = if raw == "/" {
            "index.html"
        } else {
            raw.trim_start_matches('/')
        };
        if path.contains("..") || path.contains('%') {
            continue;
        }
        let file = root.join(path);
        let bytes = std::fs::read(&file);
        let (status, body) = match bytes {
            Ok(b) => ("200 OK", b),
            Err(_) => ("404 Not Found", b"Not found".to_vec()),
        };
        let mime = match file.extension().and_then(|s| s.to_str()).unwrap_or("") {
            "wasm" => "application/wasm",
            "js" => "text/javascript",
            "css" => "text/css",
            "html" => "text/html; charset=utf-8",
            "json" => "application/json",
            "svg" => "image/svg+xml",
            _ => "application/octet-stream",
        };
        write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(&body)?;
    }
    Ok(())
}
