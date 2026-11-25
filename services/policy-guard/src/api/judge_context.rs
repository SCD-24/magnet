//! What the judge is told beside the action: the user's own request that started the run, and the
//! acting agent's handle. Both are read only when the judge is called, and a failed read sends
//! the field empty: the call is still judged.

use guard_proto::guard::v1::GetAgentPrincipalRequest;

use super::decide::judge_goal;
use super::propose::Call;

/// The run's original user request as sent to the judge: empty when there is none or it is the
/// task goal itself; else cut like the goal ([`judge_goal`]).
fn sent_request(root: Option<&str>, goal: Option<&str>) -> String {
    match root {
        Some(root) if Some(root) != goal => judge_goal(Some(root)),
        _ => String::new(),
    }
}

/// [`sent_request`] of a lookup; a failed lookup sends nothing.
fn request_or_empty(found: Result<Option<String>, sqlx::Error>, goal: Option<&str>) -> String {
    found.map_or_default(|root| sent_request(root.as_deref(), goal))
}

impl Call<'_> {
    /// `(original_user_request, agent_handle)` for the judge request.
    pub(super) async fn judge_context(&self) -> (String, String) {
        tokio::join!(self.original_user_request(), self.agent_handle())
    }

    /// The root user message of the task's run. A routine task has none, and the run is not read.
    async fn original_user_request(&self) -> String {
        if self.tp.routine_id.is_some() {
            return String::new();
        }
        let (user_id, task_id) = (&self.tp.user_id, &self.req.task_id);
        let found = self.d.store.run_request(user_id, task_id).await;
        if let Err(e) = &found {
            tracing::warn!(error = %e, task_id, "run request unreadable; judging without it");
        }
        request_or_empty(found, self.tp.goal.as_deref())
    }

    /// The acting agent's handle, from the batch's principal when prefetched.
    async fn agent_handle(&self) -> String {
        let principal = if let Some(p) = self.pre {
            p.principal.clone()
        } else {
            let req = GetAgentPrincipalRequest {
                user_id: self.tp.user_id.clone(),
                agent_id: self.req.agent_id.clone(),
            };
            self.d.principals.get_agent_principal(req).await
        };
        principal.map_or_else(
            |e| {
                let agent_id = &self.req.agent_id;
                tracing::warn!(error = %e, agent_id, "agent handle unreadable; judging without it");
                String::new()
            },
            |p| p.handle,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::decide::JUDGE_GOAL_MAX;

    #[test]
    fn a_root_request_other_than_the_goal_is_sent_and_cut_like_the_goal() {
        assert_eq!(sent_request(Some("root"), Some("goal")), "root");
        assert_eq!(sent_request(Some("root"), None), "root");
        let long = "r".repeat(JUDGE_GOAL_MAX + 1);
        let sent = sent_request(Some(&long), Some("goal"));
        assert_eq!(sent, judge_goal(Some(&long)));
        assert!(sent.len() <= JUDGE_GOAL_MAX);
    }

    #[test]
    fn no_root_request_or_one_equal_to_the_goal_sends_nothing() {
        assert_eq!(sent_request(None, Some("goal")), "");
        assert_eq!(sent_request(Some("goal"), Some("goal")), "");
    }

    #[test]
    fn a_failed_lookup_sends_nothing() {
        let failed = Err(sqlx::Error::PoolTimedOut);
        assert_eq!(request_or_empty(failed, Some("goal")), "");
        let found = Ok(Some("root".to_string()));
        assert_eq!(request_or_empty(found, Some("goal")), "root");
    }
}
