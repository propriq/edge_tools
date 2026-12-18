use super::direct::{
    is_direct_candidate_host, parse_direct_control_line, DirectControlMsg, DIRECT_RECEIVER_PY,
    DIRECT_SENDER_PY,
};
use super::model::split_remote_common_parent;
use super::tar_codec::sanitize_tar_rel_path;
use super::*;
use crate::runtime::{DeviceRuntimeSnapshot, RuntimeEventSink};
use crate::storage::Storage;
use std::path::{Path, PathBuf};
use std::time::Duration;

struct DummyRuntimeSink;
impl RuntimeEventSink for DummyRuntimeSink {
    fn emit_snapshot(&self, _snapshot: DeviceRuntimeSnapshot) {}
}

#[test]
fn sanitize_tar_rejects_traversal_and_absolute_paths() {
    assert!(sanitize_tar_rel_path(Path::new("../evil.txt")).is_none());
    assert!(sanitize_tar_rel_path(Path::new("/etc/passwd")).is_none());
    assert!(sanitize_tar_rel_path(Path::new("a/../../b")).is_none());
    assert_eq!(
        sanitize_tar_rel_path(Path::new("./dir/sub/file.log")),
        Some(PathBuf::from("dir/sub/file.log"))
    );
}

#[test]
fn split_remote_common_parent_groups_siblings() {
    let paths = vec![
        "/workspace/logs/a.log".to_string(),
        "/workspace/logs/b.log".to_string(),
    ];
    let (parent, names) = split_remote_common_parent(&paths).unwrap();
    assert_eq!(parent, "/workspace/logs");
    assert_eq!(names, vec!["a.log", "b.log"]);

    let mixed = vec!["/a/1".to_string(), "/b/2".to_string()];
    assert!(split_remote_common_parent(&mixed).is_none());
}

#[tokio::test]
async fn local_to_local_atomic_file_and_recursive_dir_preserve_content() {
    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    let src_dir = tmp.path().join("src_pkg");
    let nested = src_dir.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(src_dir.join("run.sh"), "#!/bin/sh\necho hi\n").unwrap();
    std::fs::write(nested.join("cfg.yaml"), "port: 8080\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            src_dir.join("run.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }

    let dst_dir = tmp.path().join("dst_root");
    std::fs::create_dir_all(&dst_dir).unwrap();
    // Pre-populate existing dir to verify safe atomic replacement
    std::fs::create_dir_all(dst_dir.join("src_pkg")).unwrap();
    std::fs::write(dst_dir.join("src_pkg").join("stale.txt"), "old").unwrap();

    let job = mgr.start_transfer(
        FileEndpoint::Local,
        src_dir.to_string_lossy().into_owned(),
        FileEndpoint::Local,
        dst_dir.to_string_lossy().into_owned(),
        "本机".into(),
        "本机".into(),
    );

    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let jobs = mgr.list_jobs();
        if let Some(j) = jobs.into_iter().find(|x| x.id == job.id) {
            if j.state == TransferState::Done {
                break;
            }
            assert_ne!(
                j.state,
                TransferState::Failed,
                "transfer failed: {:?}",
                j.error
            );
        }
    }

    let out_pkg = dst_dir.join("src_pkg");
    assert!(out_pkg.join("run.sh").exists());
    assert!(out_pkg.join("nested/cfg.yaml").exists());
    assert!(!out_pkg.join("stale.txt").exists());
    assert_eq!(
        std::fs::read_to_string(out_pkg.join("nested/cfg.yaml")).unwrap(),
        "port: 8080\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(out_pkg.join("run.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755);
    }
    assert!(mgr.dismiss_job(&job.id));
    assert!(mgr.list_jobs().is_empty());
}

#[tokio::test]
async fn duplicate_in_flight_transfer_is_skipped() {
    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(tmp.path()).unwrap();
    let rt = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(rt, Arc::new(NoopTransferSink));

    // Seed an active job targeting device dev-1 /home/qht/install.zip
    let first = mgr.start_transfer_batch(
        FileEndpoint::Local,
        vec!["/tmp/install.zip".into()],
        FileEndpoint::Device {
            device_id: "dev-1".into(),
        },
        "/home/qht/".into(),
        "本机".into(),
        "qht".into(),
    );
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].dst_endpoint_key, "dev-1");
    assert_eq!(first[0].item_names, vec!["install.zip".to_string()]);

    // Immediate duplicate submission to same destination (with or without trailing slash) must be skipped
    let dup = mgr.start_transfer_batch(
        FileEndpoint::Local,
        vec!["/tmp/install.zip".into()],
        FileEndpoint::Device {
            device_id: "dev-1".into(),
        },
        "/home/qht".into(),
        "本机".into(),
        "qht".into(),
    );
    assert!(dup.is_empty());

    // Cannot dismiss while still active; cancel first then dismiss
    assert!(!mgr.dismiss_job(&first[0].id));
    assert!(mgr.cancel_job(&first[0].id));
    assert!(mgr.dismiss_job(&first[0].id));
}

#[test]
fn direct_host_filter_and_control_line_parser() {
    assert!(!is_direct_candidate_host(""));
    assert!(!is_direct_candidate_host("localhost"));
    assert!(!is_direct_candidate_host("127.0.0.1"));
    assert!(!is_direct_candidate_host("::1"));
    assert!(!is_direct_candidate_host("0.0.0.0"));
    assert!(is_direct_candidate_host("192.168.21.189"));
    assert!(is_direct_candidate_host("10.0.0.8"));
    assert!(is_direct_candidate_host("robot-go2.local"));
    assert!(is_direct_candidate_host("[fe80::1]"));

    assert_eq!(
        parse_direct_control_line("READY 45123\n"),
        Some(DirectControlMsg::Ready(45123))
    );
    assert_eq!(
        parse_direct_control_line("CONNECTED"),
        Some(DirectControlMsg::Connected)
    );
    assert_eq!(
        parse_direct_control_line("PROG 1048576"),
        Some(DirectControlMsg::Progress(1_048_576))
    );
    assert_eq!(
        parse_direct_control_line("DONE 2097152\n"),
        Some(DirectControlMsg::Done(2_097_152))
    );
    assert_eq!(parse_direct_control_line("noise"), None);
}

#[tokio::test]
async fn direct_python_pipe_transfers_file_and_tar_and_rejects_bad_token() {
    // Skip cleanly on minimal environments without python3
    let has_py = tokio::process::Command::new("python3")
        .arg("--version")
        .output()
        .await
        .is_ok_and(|o| o.status.success());
    if !has_py {
        return;
    }

    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::process::Command;
    use std::process::Stdio;

    let tmp = tempfile::tempdir().unwrap();
    let token = "deadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef";

    // 1. Single-file direct transfer (600 KB binary payload)
    let src_file = tmp.path().join("payload.bin");
    let dst_file = tmp.path().join("out_payload.bin");
    let payload: Vec<u8> = (0..(600 * 1024)).map(|i| (i % 251) as u8).collect();
    std::fs::write(&src_file, &payload).unwrap();

    let mut recv = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_RECEIVER_PY,
            "file",
            dst_file.to_str().unwrap(),
            "127.0.0.1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    recv.stdin
        .take()
        .unwrap()
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();

    let mut recv_lines = BufReader::new(recv.stdout.take().unwrap()).lines();
    let ready_line = recv_lines.next_line().await.unwrap().unwrap();
    let Some(DirectControlMsg::Ready(port)) = parse_direct_control_line(&ready_line) else {
        panic!("expected READY line, got: {ready_line}");
    };

    let mut send = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_SENDER_PY,
            "file",
            "127.0.0.1",
            &port.to_string(),
            src_file.to_str().unwrap(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    send.stdin
        .take()
        .unwrap()
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();

    let mut saw_connected = false;
    let mut done_bytes = None;
    while let Some(line) = recv_lines.next_line().await.unwrap() {
        match parse_direct_control_line(&line) {
            Some(DirectControlMsg::Connected) => saw_connected = true,
            Some(DirectControlMsg::Done(n)) => done_bytes = Some(n),
            _ => {}
        }
    }
    let send_out = send.wait_with_output().await.unwrap();
    let recv_status = recv.wait().await.unwrap();
    assert!(
        send_out.status.success(),
        "sender failed: {}",
        String::from_utf8_lossy(&send_out.stderr)
    );
    assert!(recv_status.success());
    assert!(saw_connected);
    assert_eq!(done_bytes, Some(payload.len() as u64));
    assert_eq!(std::fs::read(&dst_file).unwrap(), payload);

    // 2. Directory tar streaming direct transfer
    let src_root = tmp.path().join("src_root");
    let pkg_dir = src_root.join("pkg");
    std::fs::create_dir_all(pkg_dir.join("sub")).unwrap();
    std::fs::write(pkg_dir.join("a.txt"), "alpha\n").unwrap();
    std::fs::write(pkg_dir.join("sub/b.yaml"), "ok: true\n").unwrap();
    let dst_stage = tmp.path().join("dst_stage");

    let mut recv2 = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_RECEIVER_PY,
            "tar",
            dst_stage.to_str().unwrap(),
            "127.0.0.1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    recv2
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();
    let mut recv2_lines = BufReader::new(recv2.stdout.take().unwrap()).lines();
    let ready2 = recv2_lines.next_line().await.unwrap().unwrap();
    let Some(DirectControlMsg::Ready(port2)) = parse_direct_control_line(&ready2) else {
        panic!("expected READY line, got: {ready2}");
    };

    let mut send2 = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_SENDER_PY,
            "tar",
            "127.0.0.1",
            &port2.to_string(),
            src_root.to_str().unwrap(),
            "pkg",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    send2
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();

    while recv2_lines.next_line().await.unwrap().is_some() {}
    assert!(send2.wait().await.unwrap().success());
    assert!(recv2.wait().await.unwrap().success());
    assert_eq!(
        std::fs::read_to_string(dst_stage.join("pkg/a.txt")).unwrap(),
        "alpha\n"
    );
    assert_eq!(
        std::fs::read_to_string(dst_stage.join("pkg/sub/b.yaml")).unwrap(),
        "ok: true\n"
    );

    // 3. Mismatched token MUST be rejected by receiver
    let dst_bad = tmp.path().join("bad.bin");
    let mut recv3 = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_RECEIVER_PY,
            "file",
            dst_bad.to_str().unwrap(),
            "127.0.0.1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    recv3
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();
    let mut recv3_lines = BufReader::new(recv3.stdout.take().unwrap()).lines();
    let ready3 = recv3_lines.next_line().await.unwrap().unwrap();
    let Some(DirectControlMsg::Ready(port3)) = parse_direct_control_line(&ready3) else {
        panic!("expected READY line, got: {ready3}");
    };
    let mut send3 = Command::new("python3")
        .args([
            "-u",
            "-c",
            DIRECT_SENDER_PY,
            "file",
            "127.0.0.1",
            &port3.to_string(),
            src_file.to_str().unwrap(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    send3
        .stdin
        .take()
        .unwrap()
        .write_all(b"wrong-token\n")
        .await
        .unwrap();

    assert!(!send3.wait().await.unwrap().success());
    assert!(!recv3.wait().await.unwrap().success());
    assert!(!dst_bad.exists());
}

#[test]
fn append_bounded_tail_preserves_trailing_error_after_warning_flood() {
    use super::remote_ops::append_bounded_tail;

    let mut buf = Vec::new();
    for i in 0..400 {
        let warn = format!("tar: file_{i}: time stamp 2026-12-03 is 86400 s in the future\n");
        append_bounded_tail(&mut buf, warn.as_bytes(), 256);
    }
    append_bounded_tail(&mut buf, b"tar: write error: No space left on device\n", 256);

    assert!(buf.len() <= 256);
    let text = String::from_utf8_lossy(&buf);
    assert!(text.ends_with("tar: write error: No space left on device\n"));

    // Oversized single chunk should keep only its last `cap` bytes
    let big = vec![b'x'; 500];
    let mut buf2 = Vec::new();
    append_bounded_tail(&mut buf2, &big, 128);
    assert_eq!(buf2.len(), 128);
}

#[test]
fn speed_tracker_reacts_to_stall_within_sliding_window() {
    use super::model::SpeedTracker;
    use std::time::Instant;

    let t0 = Instant::now();
    let mut tracker = SpeedTracker::new();
    let fast1 = tracker.sample_at(t0 + Duration::from_millis(500), 10 * 1024 * 1024);
    let fast2 = tracker.sample_at(t0 + Duration::from_secs(1), 20 * 1024 * 1024);
    assert!(fast1 > 10 * 1024 * 1024);
    assert!(fast2 > 10 * 1024 * 1024);

    // Stall for >2s with zero new bytes: sliding speed must drop to 0 instead of staying stuck at historical avg
    let _ = tracker.sample_at(t0 + Duration::from_secs(3), 20 * 1024 * 1024);
    let stalled = tracker.sample_at(t0 + Duration::from_secs(5), 20 * 1024 * 1024);
    assert_eq!(stalled, 0);
}

#[test]
fn extract_progress_protocol_and_format_detection() {
    use super::extract::{parse_extract_progress_line, ArchiveFormat, ExtractProgressMsg};

    assert_eq!(ArchiveFormat::detect("logs.zip"), Some(ArchiveFormat::Zip));
    assert_eq!(
        ArchiveFormat::detect("/opt/a.tar.gz"),
        Some(ArchiveFormat::TarGz)
    );
    assert_eq!(ArchiveFormat::detect("a.TGZ"), Some(ArchiveFormat::TarGz));
    assert_eq!(
        ArchiveFormat::detect("a.tar.xz"),
        Some(ArchiveFormat::TarXz)
    );
    assert_eq!(
        ArchiveFormat::detect("a.tar.bz2"),
        Some(ArchiveFormat::TarBz2)
    );
    assert_eq!(ArchiveFormat::detect("a.tar"), Some(ArchiveFormat::Tar));
    assert_eq!(ArchiveFormat::detect("a.bin"), None);

    assert_eq!(
        parse_extract_progress_line("PID 43210"),
        Some(ExtractProgressMsg::Pid(43_210))
    );
    assert_eq!(parse_extract_progress_line("PID 0"), None);
    assert_eq!(
        parse_extract_progress_line("TOTAL 104857600"),
        Some(ExtractProgressMsg::Total(104_857_600))
    );
    assert_eq!(
        parse_extract_progress_line("PROG 14680064"),
        Some(ExtractProgressMsg::Progress(14_680_064))
    );
    assert_eq!(
        parse_extract_progress_line("DONE 104857600"),
        Some(ExtractProgressMsg::Done(104_857_600))
    );
    assert_eq!(parse_extract_progress_line("noise"), None);
}

#[tokio::test]
async fn local_extract_zip_and_targz_emit_job_progress_and_unpack_safely() {
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    // 1. Build a .zip archive
    let zip_path = tmp.path().join("bundle.zip");
    {
        let f = std::fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        zw.start_file("sub/hello.txt", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(b"hello edge tools zip!").unwrap();
        zw.finish().unwrap();
    }
    let zip_out = tmp.path().join("zip_out");
    let zip_job = mgr
        .start_extract(
            FileEndpoint::Local,
            zip_path.to_string_lossy().into_owned(),
            Some(zip_out.to_string_lossy().into_owned()),
            "本机".into(),
        )
        .unwrap();
    assert_eq!(zip_job.job_kind, TransferJobKind::Extract);

    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if let Some(j) = mgr.list_jobs().into_iter().find(|x| x.id == zip_job.id) {
            if j.state == TransferState::Done {
                assert_eq!(j.bytes_done, 21);
                assert_eq!(j.bytes_total, 21);
                break;
            }
            assert_ne!(j.state, TransferState::Failed, "zip extract failed: {:?}", j.error);
        }
    }
    assert_eq!(
        std::fs::read_to_string(zip_out.join("sub/hello.txt")).unwrap(),
        "hello edge tools zip!"
    );

    // 2. Build a .tar.gz archive
    let tgz_path = tmp.path().join("pkg.tar.gz");
    {
        let f = std::fs::File::create(&tgz_path).unwrap();
        let gz = GzEncoder::new(f, Compression::fast());
        let mut tb = tar::Builder::new(gz);
        let payload = b"tar gz payload data";
        let mut header = tar::Header::new_gnu();
        header.set_size(payload.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tb.append_data(&mut header, "dir/data.txt", &payload[..])
            .unwrap();
        let gz = tb.into_inner().unwrap();
        gz.finish().unwrap();
    }
    let tgz_out = tmp.path().join("tgz_out");
    let tgz_job = mgr
        .start_extract(
            FileEndpoint::Local,
            tgz_path.to_string_lossy().into_owned(),
            Some(tgz_out.to_string_lossy().into_owned()),
            "本机".into(),
        )
        .unwrap();
    assert_eq!(tgz_job.job_kind, TransferJobKind::Extract);

    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if let Some(j) = mgr.list_jobs().into_iter().find(|x| x.id == tgz_job.id) {
            if j.state == TransferState::Done {
                assert!(j.bytes_done > 0);
                assert_eq!(j.bytes_done, j.bytes_total);
                break;
            }
            assert_ne!(j.state, TransferState::Failed, "tgz extract failed: {:?}", j.error);
        }
    }
    assert_eq!(
        std::fs::read_to_string(tgz_out.join("dir/data.txt")).unwrap(),
        "tar gz payload data"
    );
    // Staging directories must be completely removed after successful extraction
    for out_dir in [&zip_out, &tgz_out] {
        for entry in std::fs::read_dir(out_dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !name.starts_with(".edge-extract-tmp-"),
                "leftover staging dir found: {name}"
            );
        }
    }
}

#[test]
fn merge_staged_dir_preserves_existing_siblings_and_replaces_matching_files() {
    use super::extract::merge_staged_dir_local;

    let tmp = tempfile::tempdir().unwrap();
    let dst = tmp.path().join("dst");
    let stage = dst.join(".edge-extract-tmp-test");

    std::fs::create_dir_all(dst.join("config")).unwrap();
    std::fs::write(dst.join("config/keep.yaml"), "original").unwrap();
    std::fs::write(dst.join("config/app.yaml"), "old-app").unwrap();

    std::fs::create_dir_all(stage.join("config")).unwrap();
    std::fs::create_dir_all(stage.join("fresh")).unwrap();
    std::fs::write(stage.join("config/app.yaml"), "new-app").unwrap();
    std::fs::write(stage.join("config/added.yaml"), "added").unwrap();
    std::fs::write(stage.join("fresh/a.txt"), "fresh-file").unwrap();

    merge_staged_dir_local(&stage, &dst).unwrap();
    let _ = std::fs::remove_dir_all(&stage);

    assert_eq!(
        std::fs::read_to_string(dst.join("config/keep.yaml")).unwrap(),
        "original"
    );
    assert_eq!(
        std::fs::read_to_string(dst.join("config/app.yaml")).unwrap(),
        "new-app"
    );
    assert_eq!(
        std::fs::read_to_string(dst.join("config/added.yaml")).unwrap(),
        "added"
    );
    assert_eq!(
        std::fs::read_to_string(dst.join("fresh/a.txt")).unwrap(),
        "fresh-file"
    );
    assert!(!stage.exists());
}

#[tokio::test]
async fn local_extract_cancel_cleans_staging_dir_and_leaves_target_untouched() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    // Create a large stored zip (~24 MB across 24 files) so cancellation reliably hits mid-extract
    let zip_path = tmp.path().join("big.zip");
    {
        let f = std::fs::File::create(&zip_path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let chunk = vec![b'X'; 1024 * 1024];
        for i in 0..24 {
            zw.start_file(format!("pkg/part_{i:02}.bin"), opts).unwrap();
            zw.write_all(&chunk).unwrap();
        }
        zw.finish().unwrap();
    }

    let out_dir = tmp.path().join("target");
    std::fs::create_dir_all(out_dir.join("pkg")).unwrap();
    std::fs::write(out_dir.join("pkg/keep.txt"), "must-stay").unwrap();

    let job = mgr
        .start_extract(
            FileEndpoint::Local,
            zip_path.to_string_lossy().into_owned(),
            Some(out_dir.to_string_lossy().into_owned()),
            "本机".into(),
        )
        .unwrap();

    // Wait until extraction actually starts writing into staging dir, then cancel mid-extract
    for _ in 0..50 {
        if let Some(j) = mgr.list_jobs().into_iter().find(|x| x.id == job.id) {
            if j.state == TransferState::Running {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert!(mgr.cancel_job(&job.id));

    let mut final_state = TransferState::Queued;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if let Some(j) = mgr.list_jobs().into_iter().find(|x| x.id == job.id) {
            if matches!(
                j.state,
                TransferState::Cancelled | TransferState::Done | TransferState::Failed
            ) {
                final_state = j.state;
                break;
            }
        }
    }
    assert_eq!(final_state, TransferState::Cancelled);

    // Wait briefly for any detached cleanup task and assert ZERO staging dirs & ZERO partial files
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        std::fs::read_to_string(out_dir.join("pkg/keep.txt")).unwrap(),
        "must-stay"
    );
    let pkg_entries: Vec<String> = std::fs::read_dir(out_dir.join("pkg"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(pkg_entries, vec!["keep.txt".to_string()]);
    for entry in std::fs::read_dir(&out_dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.starts_with(".edge-extract-tmp-"),
            "staging dir leaked after cancel: {name}"
        );
    }
}

#[tokio::test]
async fn run_cancellable_with_grace_aborts_hung_future_and_releases_permits() {
    use super::queue::run_cancellable_with_grace;
    use tokio_util::sync::CancellationToken;

    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    // Occupy all MAX_CONCURRENT_PER_ENDPOINT permits for "local" with futures that ignore cancel
    let cancel1 = CancellationToken::new();
    let cancel2 = CancellationToken::new();

    let mgr1 = mgr.clone();
    let c1 = cancel1.clone();
    let h1 = tokio::spawn(async move {
        let _p = mgr1
            .acquire_endpoint_permits(&[&FileEndpoint::Local], &c1)
            .await
            .unwrap();
        let res = run_cancellable_with_grace(
            std::future::pending::<crate::error::AppResult<u64>>(),
            &c1,
            Duration::from_millis(50),
        )
        .await;
        assert!(matches!(res, Err(crate::error::AppError::Cancelled(_))));
    });

    let mgr2 = mgr.clone();
    let c2 = cancel2.clone();
    let h2 = tokio::spawn(async move {
        let _p = mgr2
            .acquire_endpoint_permits(&[&FileEndpoint::Local], &c2)
            .await
            .unwrap();
        let res = run_cancellable_with_grace(
            std::future::pending::<crate::error::AppResult<u64>>(),
            &c2,
            Duration::from_millis(50),
        )
        .await;
        assert!(matches!(res, Err(crate::error::AppError::Cancelled(_))));
    });

    // Wait until both permits are actually held
    for _ in 0..50 {
        if mgr.endpoint_semaphore("local").available_permits() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(mgr.endpoint_semaphore("local").available_permits(), 0);

    // Cancel both hung tasks; permits must be reclaimed within the short grace window
    cancel1.cancel();
    cancel2.cancel();
    tokio::time::timeout(Duration::from_secs(1), async {
        h1.await.unwrap();
        h2.await.unwrap();
    })
    .await
    .expect("hung cancelled tasks must abort after grace window");

    assert_eq!(
        mgr.endpoint_semaphore("local").available_permits(),
        model::MAX_CONCURRENT_PER_ENDPOINT
    );
}

#[tokio::test]
async fn cancelling_connecting_remote_jobs_never_leaves_next_job_stuck_queued() {
    use crate::storage::CreateDeviceInput;

    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();

    // Seed a remote device pointing to a non-routable TEST-NET address so TCP connect stalls
    let dev = storage
        .create_device(CreateDeviceInput {
            name: "hung-robot".into(),
            short_code: None,
            kind: Some("edge".into()),
            group_id: None,
            favorite: None,
            host: "192.0.2.1".into(),
            port: Some(22),
            username: Some("root".into()),
            auth_type: Some("password".into()),
            key_path: None,
            password: Some("secret".into()),
            passphrase: None,
            copy_secret_from_device_id: None,
            jump_device_id: None,
            is_jump_host: None,
            host_device_id: None,
            board_role: None,
            log_root: Some("/tmp".into()),
            default_dir: Some("/tmp".into()),
            web_port: None,
            notes: None,

            ..Default::default()
        })
        .unwrap();

    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    let src_file = tmp.path().join("hello.txt");
    std::fs::write(&src_file, "payload").unwrap();
    let dst_dir = tmp.path().join("dst");
    std::fs::create_dir_all(&dst_dir).unwrap();

    // Start 2 local->remote uploads that will stall waiting for the unreachable device
    let j1 = mgr.start_transfer(
        FileEndpoint::Local,
        src_file.to_string_lossy().into_owned(),
        FileEndpoint::Device {
            device_id: dev.id.clone(),
        },
        "/tmp".into(),
        "本机".into(),
        "hung-robot".into(),
    );
    let j2 = mgr.start_transfer(
        FileEndpoint::Local,
        src_file.to_string_lossy().into_owned(),
        FileEndpoint::Device {
            device_id: dev.id.clone(),
        },
        "/tmp".into(),
        "本机".into(),
        "hung-robot".into(),
    );

    // Wait briefly so both enter Running and hold both "local" permits
    for _ in 0..50 {
        if mgr.endpoint_semaphore("local").available_permits() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Cancel both stalled jobs and immediately enqueue a 3rd local transfer
    assert!(mgr.cancel_job(&j1.id));
    assert!(mgr.cancel_job(&j2.id));

    let j3 = mgr.start_transfer(
        FileEndpoint::Local,
        src_file.to_string_lossy().into_owned(),
        FileEndpoint::Local,
        dst_dir.to_string_lossy().into_owned(),
        "本机".into(),
        "本机".into(),
    );

    // j3 must NOT stay stuck in Queued; it should finish promptly once j1/j2 release permits
    let mut finished = false;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(30)).await;
        if let Some(j) = mgr.list_jobs().into_iter().find(|x| x.id == j3.id) {
            if j.state == TransferState::Done {
                finished = true;
                break;
            }
            assert_ne!(j.state, TransferState::Failed, "j3 failed: {:?}", j.error);
        }
    }
    assert!(
        finished,
        "subsequent transfer stayed stuck instead of completing: {:?}",
        mgr.list_jobs()
    );
    assert_eq!(
        std::fs::read_to_string(dst_dir.join("hello.txt")).unwrap(),
        "payload"
    );
}

#[tokio::test]
async fn try_mark_running_does_not_overwrite_cancelled_job() {
    use tokio_util::sync::CancellationToken;

    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    // Hold all local permits so a new job stays Queued while we cancel it
    let _p1 = mgr.endpoint_semaphore("local").acquire_owned().await.unwrap();
    let _p2 = mgr.endpoint_semaphore("local").acquire_owned().await.unwrap();

    let j = mgr.start_transfer(
        FileEndpoint::Local,
        "/tmp/nonexistent".into(),
        FileEndpoint::Local,
        "/tmp".into(),
        "本机".into(),
        "本机".into(),
    );
    assert!(mgr.cancel_job(&j.id));

    let dummy_cancel = CancellationToken::new();
    assert!(!mgr.try_mark_running(&j.id, &dummy_cancel));
    let state = mgr
        .list_jobs()
        .into_iter()
        .find(|x| x.id == j.id)
        .unwrap()
        .state;
    assert_eq!(state, TransferState::Cancelled);
}

#[tokio::test]
async fn cancel_all_marks_all_active_jobs_cancelled_for_shutdown() {
    let tmp = tempfile::tempdir().unwrap();
    let storage = Storage::open(&tmp.path().join("data")).unwrap();
    let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummyRuntimeSink));
    let mgr = TransferManager::new(runtime, Arc::new(NoopTransferSink));

    // Hold local permits so queued jobs remain active until cancel_all()
    let _p1 = mgr.endpoint_semaphore("local").acquire_owned().await.unwrap();
    let _p2 = mgr.endpoint_semaphore("local").acquire_owned().await.unwrap();

    let j1 = mgr.start_transfer(
        FileEndpoint::Local,
        "/tmp/nonexistent-a".into(),
        FileEndpoint::Local,
        "/tmp".into(),
        "本机".into(),
        "本机".into(),
    );
    let j2 = mgr.start_transfer(
        FileEndpoint::Local,
        "/tmp/nonexistent-b".into(),
        FileEndpoint::Local,
        "/tmp".into(),
        "本机".into(),
        "本机".into(),
    );

    mgr.cancel_all();

    let jobs = mgr.list_jobs();
    for id in [&j1.id, &j2.id] {
        let state = &jobs.iter().find(|x| &x.id == id).unwrap().state;
        assert_eq!(state, &TransferState::Cancelled);
    }
}
