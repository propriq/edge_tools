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
}
