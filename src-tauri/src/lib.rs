mod live_server;

use live_server::{LiveServerManager, LiveServerStatus};
use serde::Serialize;
use std::fs;
use std::path::Path;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
struct PickedFolder {
    path: String,
    name: String,
}

#[derive(Serialize)]
struct AudioFileEntry {
    rel_path: String,
    full_path: String,
}

fn is_audio_file(path: &Path) -> bool {
    match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => matches!(
            ext.to_ascii_lowercase().as_str(),
            "wav" | "mp3" | "m4a" | "aac" | "ogg" | "flac" | "webm" | "aif" | "aiff"
        ),
        None => false,
    }
}

#[tauri::command]
fn pick_audio_folder(app: tauri::AppHandle) -> Option<PickedFolder> {
    let picked = app.dialog().file().blocking_pick_folder()?;
    let path_buf = picked.into_path().ok()?;
    let name = path_buf
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Local Folder")
        .to_string();
    Some(PickedFolder {
        path: path_buf.to_string_lossy().to_string(),
        name,
    })
}

#[tauri::command]
fn scan_audio_folder(folder_path: String) -> Result<Vec<AudioFileEntry>, String> {
    let root = Path::new(&folder_path);
    if !root.exists() || !root.is_dir() {
        return Err("Folder does not exist".to_string());
    }

    let mut entries: Vec<AudioFileEntry> = Vec::new();
    let read_dir = fs::read_dir(root).map_err(|e| e.to_string())?;

    for item in read_dir.flatten() {
        let path = item.path();
        let file_name = item.file_name().to_string_lossy().to_string();
        if file_name.starts_with('.') {
            continue;
        }
        if path.is_file() && is_audio_file(&path) {
            entries.push(AudioFileEntry {
                rel_path: file_name,
                full_path: path.to_string_lossy().to_string(),
            });
        } else if path.is_dir() {
            if let Ok(sub_dir) = fs::read_dir(&path) {
                for sub_item in sub_dir.flatten() {
                    let sub_path = sub_item.path();
                    let sub_name = sub_item.file_name().to_string_lossy().to_string();
                    if sub_name.starts_with('.') {
                        continue;
                    }
                    if sub_path.is_file() && is_audio_file(&sub_path) {
                        entries.push(AudioFileEntry {
                            rel_path: format!("{}/{}", file_name, sub_name),
                            full_path: sub_path.to_string_lossy().to_string(),
                        });
                    }
                }
            }
        }
    }

    entries.sort_by(|a, b| a.rel_path.to_lowercase().cmp(&b.rel_path.to_lowercase()));
    Ok(entries)
}

#[tauri::command]
async fn start_live_server(
    app: tauri::AppHandle,
    mgr: State<'_, LiveServerManager>,
    port: Option<u16>,
) -> Result<LiveServerStatus, String> {
    mgr.start(app, port.unwrap_or(8787)).await
}

#[tauri::command]
fn stop_live_server(mgr: State<'_, LiveServerManager>) -> LiveServerStatus {
    mgr.stop();
    mgr.status()
}

#[tauri::command]
fn get_live_server_status(mgr: State<'_, LiveServerManager>) -> LiveServerStatus {
    mgr.status()
}

#[tauri::command]
fn broadcast_live_state(mgr: State<'_, LiveServerManager>, state_json: String) {
    mgr.broadcast(state_json);
}

#[tauri::command]
fn acknowledge_remote(mgr: tauri::State<'_, LiveServerManager>, request_id: usize, ok: bool) {
    mgr.acknowledge(request_id, ok);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(LiveServerManager::new())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            pick_audio_folder,
            scan_audio_folder,
            start_live_server,
            stop_live_server,
            get_live_server_status,
            broadcast_live_state,
            acknowledge_remote
        ])
        .run(tauri::generate_context!())
        .expect("error while running StageFlow");
}
