use std::collections::HashMap;
use std::sync::Mutex;

use exec_token::CLOCK_SKEW_SECS;

pub const DEFAULT_MAX_ENTRIES: usize = 1_000_000;

struct State {
    entries: HashMap<String, (u32, u64)>,
    last_sweep: u64,
}

pub struct ReplayCache {
    state: Mutex<State>,
    max_entries: usize,
}

impl Default for ReplayCache {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_ENTRIES)
    }
}

impl ReplayCache {
    #[must_use]
    pub fn new(max_entries: usize) -> Self {
        Self {
            state: Mutex::new(State {
                entries: HashMap::new(),
                last_sweep: 0,
            }),
            max_entries,
        }
    }

    #[must_use]
    pub fn try_use(&self, jti: &str, max_uses: u32, exp: u64, now: u64) -> bool {
        let mut st = self.state.lock().expect("replay lock");
        if st.last_sweep != now {
            st.entries.retain(|_, (_, until)| *until >= now);
            st.last_sweep = now;
        }
        if let Some((uses, _)) = st.entries.get_mut(jti) {
            if *uses >= max_uses {
                return false;
            }
            *uses += 1;
            return true;
        }
        if max_uses == 0 || st.entries.len() >= self.max_entries {
            return false;
        }
        st.entries
            .insert(jti.to_string(), (1, exp.saturating_add(CLOCK_SKEW_SECS)));
        true
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.state.lock().expect("replay lock").entries.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
