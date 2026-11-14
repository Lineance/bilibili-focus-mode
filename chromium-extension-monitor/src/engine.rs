use crate::config::Timing;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceId {
    pub pid: u32,
    pub created: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Idle,
    AwaitingExtension,
    Monitoring,
    GracePeriod,
    Closing,
    Terminating,
    Paused,
    Faulted,
    WouldClose,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Warning { reason: &'static str, deadline: u64 },
    RequestClose(InstanceId),
    Terminate(InstanceId),
    WouldClose(InstanceId),
}

/// Pure state machine: all timestamps are elapsed active milliseconds supplied by
/// the caller. Wall clock time and OS side effects cannot influence decisions.
#[derive(Debug)]
pub struct Engine {
    pub state: State,
    pub instance: Option<InstanceId>,
    pub session: Option<String>,
    pub deadline: Option<u64>,
    pub reason: Option<String>,
    /// Whether a close deadline may arm at all. Configurations that require a
    /// first handshake start disarmed so a fresh install cannot kill the browser
    /// the user is still setting up.
    pub armed: bool,
    timing: Timing,
    enabled: bool,
    last_heartbeat: u64,
    dry_run: bool,
}
impl Engine {
    pub fn new(timing: Timing, enabled: bool, dry_run: bool, armed: bool) -> Self {
        Self {
            state: if enabled { State::Idle } else { State::Paused },
            instance: None,
            session: None,
            deadline: None,
            reason: None,
            armed,
            timing,
            enabled,
            last_heartbeat: 0,
            dry_run,
        }
    }
    pub fn observe(&mut self, instance: Option<InstanceId>, now: u64) {
        if self.instance == instance {
            return;
        }
        self.instance = instance;
        self.session = None;
        self.reason = None;
        self.deadline = if self.enabled && self.armed && self.instance.is_some() {
            Some(now + self.timing.startup_ms)
        } else {
            None
        };
        self.state = if !self.enabled {
            State::Paused
        } else if self.instance.is_some() {
            State::AwaitingExtension
        } else {
            State::Idle
        };
    }
    /// Arming only starts a fresh deadline; disarming cancels any pending close so
    /// a forgotten installation cannot terminate a browser it never verified.
    pub fn set_armed(&mut self, armed: bool, now: u64) {
        if armed == self.armed {
            return;
        }
        self.armed = armed;
        if !armed {
            if matches!(
                self.state,
                State::AwaitingExtension | State::GracePeriod | State::WouldClose
            ) {
                self.state = if self.instance.is_some() {
                    State::AwaitingExtension
                } else {
                    State::Idle
                };
                self.deadline = None;
                self.reason = None;
            }
            return;
        }
        if self.enabled
            && self.instance.is_some()
            && self.session.is_none()
            && matches!(self.state, State::Idle | State::AwaitingExtension)
        {
            self.state = State::AwaitingExtension;
            self.deadline = Some(now + self.timing.startup_ms);
            self.reason = None;
        }
    }
    pub fn set_enabled(&mut self, enabled: bool, now: u64) {
        if enabled == self.enabled {
            return;
        }
        self.enabled = enabled;
        self.reason = None;
        self.deadline = None;
        self.state = if !enabled {
            State::Paused
        } else if self.instance.is_none() {
            State::Idle
        } else if self.session.is_some()
            && now.saturating_sub(self.last_heartbeat) < self.timing.heartbeat_timeout_ms
        {
            State::Monitoring
        } else {
            self.deadline = self.armed.then(|| now + self.timing.startup_ms);
            State::AwaitingExtension
        };
    }
    pub fn connected(&mut self, instance: &InstanceId, session: String, now: u64) -> bool {
        if self.instance.as_ref() != Some(instance)
            || matches!(self.state, State::Terminating | State::Faulted)
        {
            return false;
        }
        self.session = Some(session);
        self.last_heartbeat = now;
        self.deadline = None;
        self.reason = None;
        self.state = if self.enabled {
            State::Monitoring
        } else {
            State::Paused
        };
        true
    }
    pub fn heartbeat(&mut self, session: &str, now: u64) {
        if self.session.as_deref() != Some(session)
            || matches!(self.state, State::Faulted | State::Terminating)
        {
            return;
        }
        self.last_heartbeat = now;
        if self.enabled
            && matches!(
                self.state,
                State::GracePeriod | State::AwaitingExtension | State::WouldClose
            )
        {
            self.state = State::Monitoring;
            self.deadline = None;
            self.reason = None;
        }
    }
    pub fn disconnected(&mut self, session: &str, now: u64) -> Vec<Action> {
        if self.session.as_deref() != Some(session) {
            return vec![];
        }
        self.session = None;
        if self.enabled && self.state == State::Monitoring {
            self.warn("connectionLost", now)
        } else {
            vec![]
        }
    }
    fn warn(&mut self, reason: &'static str, now: u64) -> Vec<Action> {
        self.state = State::GracePeriod;
        self.reason = Some(reason.into());
        let deadline = now + self.timing.grace_ms;
        self.deadline = Some(deadline);
        vec![Action::Warning { reason, deadline }]
    }
    /// Resume opens one bounded recovery window. Existing live sessions can
    /// recover it with a fresh heartbeat; stale disconnects never extend it.
    pub fn resumed(&mut self, now: u64) {
        if !self.enabled
            || !self.armed
            || self.instance.is_none()
            || matches!(self.state, State::Terminating | State::Faulted)
        {
            return;
        }
        self.state = State::AwaitingExtension;
        self.deadline = Some(now + self.timing.resume_ms);
        self.reason = Some("systemResumed".into());
    }
    pub fn heartbeat_age(&self, now: u64) -> u64 {
        now.saturating_sub(self.last_heartbeat)
    }
    pub fn fault(&mut self, reason: String) {
        self.state = State::Faulted;
        self.reason = Some(reason);
        self.deadline = None;
    }
    pub fn tick(&mut self, now: u64) -> Vec<Action> {
        if !self.enabled {
            return vec![];
        }
        match self.state {
            State::Monitoring
                if now.saturating_sub(self.last_heartbeat) >= self.timing.heartbeat_timeout_ms =>
            {
                self.warn("heartbeatTimeout", now)
            }
            State::AwaitingExtension if self.deadline.is_some_and(|end| now >= end) => {
                self.warn("extensionNotConnected", now)
            }
            State::GracePeriod if self.deadline.is_some_and(|end| now >= end) => {
                let Some(instance) = self.instance.clone() else {
                    return vec![];
                };
                if self.dry_run {
                    self.state = State::WouldClose;
                    self.deadline = None;
                    vec![Action::WouldClose(instance)]
                } else {
                    self.state = State::Closing;
                    self.deadline = Some(now + self.timing.close_wait_ms);
                    vec![Action::RequestClose(instance)]
                }
            }
            State::Closing if self.deadline.is_some_and(|end| now >= end) => {
                self.state = State::Terminating;
                self.deadline = None;
                self.instance
                    .clone()
                    .map(Action::Terminate)
                    .into_iter()
                    .collect()
            }
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn id(pid: u32) -> InstanceId {
        InstanceId { pid, created: 10 }
    }
    fn timing() -> Timing {
        Timing {
            startup_ms: 1000,
            heartbeat_timeout_ms: 1000,
            grace_ms: 500,
            close_wait_ms: 200,
            resume_ms: 900,
        }
    }
    fn engine(dry: bool) -> Engine {
        let mut e = Engine::new(timing(), true, dry, true);
        e.observe(Some(id(1)), 0);
        e
    }
    #[test]
    fn a_fresh_installation_never_closes_before_its_first_handshake() {
        let mut e = Engine::new(timing(), true, false, false);
        e.observe(Some(id(1)), 0);
        assert_eq!(e.state, State::AwaitingExtension);
        assert_eq!(e.deadline, None);
        assert!(e.tick(999_999).is_empty());
        e.set_armed(true, 1_000_000);
        assert!(e.tick(1_000_999).is_empty());
        assert!(matches!(e.tick(1_001_000)[0], Action::Warning { .. }));
    }
    #[test]
    fn disarming_cancels_a_pending_close_and_never_rearms_the_grace_window() {
        let mut e = engine(false);
        e.tick(1000);
        assert_eq!(e.state, State::GracePeriod);
        e.set_armed(false, 1100);
        assert_eq!(e.state, State::AwaitingExtension);
        assert!(e.tick(999_999).is_empty());
        e.set_armed(true, 1_000_000);
        assert!(e.tick(1_000_999).is_empty());
        assert!(matches!(e.tick(1_001_000)[0], Action::Warning { .. }));
    }
    #[test]
    fn delayed_arming_never_arms_over_a_live_session() {
        let mut e = Engine::new(timing(), true, false, false);
        e.observe(Some(id(1)), 0);
        e.connected(&id(1), "s".into(), 10);
        e.set_armed(true, 20);
        assert_eq!(e.state, State::Monitoring);
        assert_eq!(e.deadline, None);
    }
    #[test]
    fn startup_without_any_host_closes_after_two_distinct_deadlines() {
        let mut e = engine(false);
        assert!(e.tick(999).is_empty());
        assert!(matches!(e.tick(1000)[0], Action::Warning { .. }));
        assert_eq!(e.tick(1500), vec![Action::RequestClose(id(1))]);
        assert!(e.tick(1699).is_empty());
        assert_eq!(e.tick(1700), vec![Action::Terminate(id(1))]);
        assert!(e.tick(99999).is_empty());
    }
    #[test]
    fn reconnect_cancels_deadline_and_old_disconnect_is_ignored() {
        let mut e = engine(false);
        e.connected(&id(1), "old".into(), 0);
        e.disconnected("old", 100);
        e.connected(&id(1), "new".into(), 599);
        e.disconnected("old", 600);
        assert!(e.tick(700).is_empty());
        assert_eq!(e.state, State::Monitoring);
    }
    #[test]
    fn repeated_disconnect_does_not_extend_grace() {
        let mut e = engine(false);
        e.connected(&id(1), "s".into(), 0);
        e.disconnected("s", 100);
        e.disconnected("s", 500);
        assert_eq!(e.tick(600), vec![Action::RequestClose(id(1))]);
    }
    #[test]
    fn heartbeat_recovers_stalled_but_live_session() {
        let mut e = engine(false);
        e.connected(&id(1), "s".into(), 0);
        e.tick(1000);
        e.heartbeat("s", 1499);
        assert!(e.tick(1500).is_empty());
        assert_eq!(e.state, State::Monitoring);
    }
    #[test]
    fn old_browser_events_cannot_arm_reused_pid() {
        let mut e = engine(false);
        e.connected(&id(1), "s".into(), 0);
        e.disconnected("s", 100);
        let reused = InstanceId {
            pid: 1,
            created: 11,
        };
        e.observe(Some(reused), 500);
        assert!(!e.connected(&id(1), "old".into(), 600));
        assert!(e.tick(600).is_empty());
        assert_eq!(e.state, State::AwaitingExtension);
    }
    #[test]
    fn normal_exit_removes_all_pending_actions() {
        let mut e = engine(false);
        e.tick(1000);
        e.observe(None, 1499);
        assert!(e.tick(99999).is_empty());
        assert_eq!(e.state, State::Idle);
    }
    #[test]
    fn local_pause_cancels_close_and_can_resume_with_live_heartbeat() {
        let mut e = engine(false);
        e.connected(&id(1), "s".into(), 0);
        e.tick(1000);
        e.set_enabled(false, 1100);
        assert!(e.tick(1500).is_empty());
        e.heartbeat("s", 1600);
        e.set_enabled(true, 1700);
        assert_eq!(e.state, State::Monitoring);
    }
    #[test]
    fn system_resume_never_immediately_forces_termination() {
        let mut e = engine(false);
        e.tick(1000);
        e.tick(1500);
        e.resumed(50000);
        assert!(e.tick(50000).is_empty());
        assert!(matches!(e.tick(50900)[0], Action::Warning { .. }));
    }
    #[test]
    fn system_resume_does_not_rearm_a_faulted_identity() {
        let mut e = engine(false);
        e.fault("ambiguous target".into());
        e.resumed(50000);
        assert_eq!(e.state, State::Faulted);
        assert!(e.tick(100000).is_empty());
    }
    #[test]
    fn dry_run_and_faults_never_invoke_real_close() {
        let mut e = engine(true);
        e.tick(1000);
        assert_eq!(e.tick(1500), vec![Action::WouldClose(id(1))]);
        assert!(e.tick(99999).is_empty());
        e.fault("ambiguous identity".into());
        assert!(e.tick(100000).is_empty());
    }
    #[test]
    fn invalid_session_heartbeats_do_not_postpone_timeout() {
        let mut e = engine(false);
        e.connected(&id(1), "new".into(), 0);
        e.heartbeat("old", 999);
        assert!(matches!(e.tick(1000)[0], Action::Warning { .. }));
    }
}
