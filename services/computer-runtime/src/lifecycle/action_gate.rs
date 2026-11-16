//! Which inputs need a VM on the target image: an older daemon does not know them.

use token_verify::input::is_home_file;

use super::action::EXEC_KIND;
use super::programs::RUN_JOB_KIND;

/// Fewest arguments of an `exec` that carries an option: a plain one has only its command and
/// timeout.
const EXEC_PLAIN_ARGS: usize = 2;

/// Whether an input of `kind` with `args` needs a daemon of the target image: a home input, a
/// `run_job`, or an `exec` with options (more than its command and timeout).
pub(super) fn needs_current_image(kind: &str, args: &[String]) -> bool {
    is_home_file(kind)
        || kind == RUN_JOB_KIND
        || (kind == EXEC_KIND && args.len() > EXEC_PLAIN_ARGS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(n: usize) -> Vec<String> {
        vec![String::new(); n]
    }

    #[test]
    fn home_inputs_jobs_and_execs_with_options_need_the_current_image() {
        assert!(needs_current_image("home_read", &args(1)));
        assert!(needs_current_image("home_write", &args(2)));
        assert!(needs_current_image("run_job", &args(5)));
        assert!(needs_current_image("exec", &args(5)));
    }

    #[test]
    fn a_plain_exec_and_the_older_kinds_run_on_any_image() {
        assert!(!needs_current_image("exec", &args(2)));
        assert!(!needs_current_image("exec_root", &args(2)));
        assert!(!needs_current_image("start_program", &args(5)));
        assert!(!needs_current_image("click", &args(1)));
    }
}
