pub mod manifest;
pub mod service;

pub use manifest::{
    current_updater_target, detect_package_format, InstallMode, GITEE_RELEASES_PAGE,
    GITHUB_RELEASES_PAGE,
};
pub use service::{NoopUpdateSink, UpdateCheckResult, UpdateEventSink, UpdateProgressEvent, UpdateService};
