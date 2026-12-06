-- Owning component: operational-store (additive, idempotent).
-- Refs #1430 (E1, infosec N3). Permanent agent delete releases the agent's own shared folder as
-- platform_api_files, in the cleanup transaction. It must re-check, under the per-user lock and
-- inside that transaction, that the agent is still archived, so an agent that was unarchived
-- after the first check is not released. platform_api_files has no read of registry.agent, so it
-- gets the one answer computer_service already gets (0102): computer.agent_programs_should_stop,
-- a SECURITY DEFINER boolean (true when the agent is archived or gone, false when it is active),
-- tenant-checked through registry.agent's row-level security and an error without app.user_id.
-- It returns no agent data and cannot list agents. No table or column grant is added.
GRANT EXECUTE ON FUNCTION computer.agent_programs_should_stop(text) TO platform_api_files;
