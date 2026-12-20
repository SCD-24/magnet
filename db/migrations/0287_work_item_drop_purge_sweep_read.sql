SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS purge_sweep_read ON runtime.work_item;
