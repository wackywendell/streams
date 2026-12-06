//! `streams setup` subcommand handler.

use streams::setup::{
    self, ComponentReport, ComponentStatus, SetupOptions, SetupReport, ValidationStatus,
};

use super::{App, CliError, Output, Result, args::SetupArgs, result_data};

impl App {
    pub(super) fn setup_cmd(&self, args: SetupArgs) -> Result<Output> {
        let options = SetupOptions {
            all: args.all,
            only: args.only,
            skill: toggle(args.skill, args.no_skill),
            herdr_app: toggle(args.herdr_app, args.no_herdr_app),
            herdr_layout: toggle(args.herdr_layout, args.no_herdr_layout),
            agy_plugin: toggle(args.agy_plugin, args.no_agy_plugin),
            check: args.check,
        };

        let report = setup::run(&options, &self.environment, &self.cwd)
            .map_err(|error| CliError::message(error.to_string()))?;
        let value = result_data(&report)?;
        let plain = format_report(&report);
        let mut output = Output::plain(value, plain);
        if !report.ok {
            output.code = 1;
        }
        Ok(output)
    }
}

fn toggle(enable: bool, disable: bool) -> Option<bool> {
    if enable {
        Some(true)
    } else if disable {
        Some(false)
    } else {
        None
    }
}

fn format_report(report: &SetupReport) -> String {
    report
        .components
        .iter()
        .map(format_component)
        .collect::<Vec<_>>()
        .join("\n")
}

fn format_component(item: &ComponentReport) -> String {
    let mut notes = Vec::new();

    if let Some(reason) = &item.reason {
        notes.push(reason.clone());
    } else if matches!(
        item.status,
        ComponentStatus::Installed
            | ComponentStatus::Updated
            | ComponentStatus::WouldInstall
            | ComponentStatus::WouldUpdate
    ) {
        let mut counts = Vec::new();
        if item.written > 0 {
            let noun = if item.written == 1 { "file" } else { "files" };
            let verb = match item.status {
                ComponentStatus::WouldInstall | ComponentStatus::WouldUpdate => "to write",
                _ => "written",
            };
            counts.push(format!("{} {noun} {verb}", item.written));
        }
        if item.removed > 0 {
            let noun = if item.removed == 1 { "file" } else { "files" };
            let verb = match item.status {
                ComponentStatus::WouldInstall | ComponentStatus::WouldUpdate => "to remove",
                _ => "removed",
            };
            counts.push(format!("{} stale {noun} {verb}", item.removed));
        }
        if !counts.is_empty() {
            notes.push(counts.join(", "));
        }
    }

    if let Some(validation) = &item.validation {
        match validation.status {
            ValidationStatus::Passed => notes.push(format!("{} check: ok", validation.tool)),
            ValidationStatus::Skipped => {
                let detail = validation
                    .detail
                    .as_deref()
                    .unwrap_or("validator not found");
                notes.push(detail.to_owned());
            }
            ValidationStatus::Failed => {
                let detail = validation.detail.as_deref().unwrap_or("validation failed");
                notes.push(format!("{} check FAILED: {detail}", validation.tool));
            }
        }
    }

    let base = format!(
        "{}: {} {}",
        item.component.as_str(),
        item.status.as_label(),
        item.path.display()
    );
    if notes.is_empty() {
        base
    } else {
        format!("{base} ({})", notes.join("; "))
    }
}
