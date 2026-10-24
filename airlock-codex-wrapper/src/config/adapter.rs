//! 설정 파일 읽기 어댑터.

use std::io::ErrorKind;

use super::model::{LoadState, LoadedConfig, WrapperConfig};
use super::service;

/// 실행 파일 옆 설정 파일을 읽는다. 어떤 경우에도 실패하지 않고 기본값으로 대체한다.
/// 로거 초기화 전에 호출되므로 결과는 반환만 하고 기록은 `report` 에서 한다.
pub fn load() -> LoadedConfig {
    let path = match std::env::current_exe()
    {
        Ok(exe) => service::config_path_for(&exe),
        Err(err) => return LoadedConfig { path: None, config: WrapperConfig::default(), state: LoadState::Failed(format!("current_exe failed: {}", err)) },
    };
    let Some(path) = path else {
        return LoadedConfig { path: None, config: WrapperConfig::default(), state: LoadState::Failed(String::from("executable has no file name")) };
    };
    match std::fs::read_to_string(&path)
    {
        Ok(text) => match service::parse(&text)
        {
            Ok(config) => LoadedConfig { path: Some(path), config, state: LoadState::Loaded },
            Err(err) => LoadedConfig { path: Some(path), config: WrapperConfig::default(), state: LoadState::Failed(err) },
        },
        Err(err) if err.kind() == ErrorKind::NotFound => LoadedConfig { path: Some(path), config: WrapperConfig::default(), state: LoadState::Missing },
        Err(err) => LoadedConfig { path: Some(path), config: WrapperConfig::default(), state: LoadState::Failed(err.to_string()) },
    }
}

/// 설정 파일 읽기 결과를 기록한다.
pub fn report(loaded: &LoadedConfig) {
    let shown = loaded.path.as_ref().map(|path| path.display().to_string()).unwrap_or_else(|| String::from("<unknown>"));
    match &loaded.state
    {
        LoadState::Loaded => log::info!("config loaded: {} {:?}", shown, loaded.config),
        LoadState::Missing => log::info!("config not found: {} (defaults used)", shown),
        LoadState::Failed(err) => log::warn!("config ignored: {}: {}", shown, err),
    }
}
