#![allow(clippy::too_many_lines, clippy::result_large_err)]

mod image_common;

use image_common::*;

const DISPLAY_BASE: i32 = 300;

#[tokio::test]
async fn shared_is_root_shared_2770_with_a_default_acl_and_agents_edit_each_others_files() {
    let Some(vm) = vm(Role::Shared) else { return };
    let (a, b) = (new_agent(), new_agent());
    ensure(&vm, &a, false).await;
    ensure(&vm, &b, false).await;

    assert_eq!(
        exec(&vm, &["stat", "-c", "%U:%G %a", "/shared"]).must("stat /shared"),
        "root:shared 2770"
    );
    let acl = exec(&vm, &["getfacl", "-p", "/shared"]).must("getfacl");
    assert!(
        acl.contains("default:group::rwx"),
        "no default g::rwX ACL:\n{acl}"
    );
    for id in [&a, &b] {
        assert!(groups_of(&vm, &user_of(id)).contains("shared"));
        assert!(read_write_paths(&vm, id).contains("/shared"));
        let status = proc_status(&vm, main_pid(&vm, id));
        assert_eq!(status_field(&status, "Umask"), "0077", "the unit's UMask");
        assert!(
            status_field(&status, "Groups")
                .split_whitespace()
                .any(|g| g == shared_gid(&vm)),
            "the desktop process is not in group shared"
        );
    }

    let dir = format!("/shared/{}", user_of(&a));
    in_unit(
        &vm,
        &a,
        &format!("mkdir '{dir}' && echo from-a > '{dir}/a.txt' && mkdir '{dir}/sub' && echo 1 > '{dir}/sub/f.txt'"),
    )
    .must("A creates files in /shared");
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a %U:%G", &format!("{dir}/a.txt")]).must("stat a.txt"),
        format!("660 {}:shared", user_of(&a))
    );
    assert_eq!(
        exec(&vm, &["stat", "-c", "%a", &format!("{dir}/sub")]).must("stat sub"),
        "2770"
    );

    in_unit(
        &vm,
        &b,
        &format!(
            "set -e; test \"$(cat '{dir}/a.txt')\" = from-a; echo more >> '{dir}/a.txt'; \
             mv '{dir}/a.txt' '{dir}/renamed.txt'; echo edited > '{dir}/sub/f.txt'; \
             mv '{dir}/sub/f.txt' '{dir}/sub/g.txt'; rm '{dir}/sub/g.txt'; rmdir '{dir}/sub'; \
             echo b-file > '{dir}/b.txt'"
        ),
    )
    .must("B edits A's files in /shared");
    assert_eq!(
        exec(&vm, &["cat", &format!("{dir}/renamed.txt")]).must("cat renamed"),
        "from-a\nmore"
    );
    in_unit(
        &vm,
        &a,
        &format!("set -e; echo more >> '{dir}/b.txt'; rm '{dir}/b.txt' '{dir}/renamed.txt'; rmdir '{dir}'"),
    )
    .must("A edits B's file in /shared");
    assert!(!sh(&vm, &format!("test -e '{dir}'")).ok());
}

#[tokio::test]
async fn an_isolated_vm_without_shared_enabled_has_no_shared_folder_for_its_agent() {
    let Some(vm) = vm(Role::Isolated) else { return };
    let id = new_agent();
    ensure(&vm, &id, false).await;
    let user = user_of(&id);
    assert!(
        !sh(&vm, "test -e /shared").ok(),
        "/shared exists on an isolated VM"
    );
    assert!(!groups_of(&vm, &user).contains("shared"));
    assert!(!read_write_paths(&vm, &id).contains("/shared"));
    assert!(!in_unit(&vm, &id, "ls /shared").ok());
    assert!(!in_unit(&vm, &id, "mkdir /shared").ok());
    let status = proc_status(&vm, main_pid(&vm, &id));
    assert!(
        !status_field(&status, "Groups")
            .split_whitespace()
            .any(|g| g == shared_gid(&vm)),
        "the desktop process is in group shared"
    );
}

#[tokio::test]
async fn shared_enabled_toggles_access_on_an_isolated_vm_even_with_files_in_shared() {
    let Some(vm) = vm(Role::Flip) else { return };
    let id = new_agent();
    let (user, display) = (user_of(&id), next_display());

    ensure_on(&vm, &id, true, display).await;
    assert_eq!(
        exec(&vm, &["stat", "-c", "%U:%G %a", "/shared"]).must("stat /shared"),
        "root:shared 2770"
    );
    assert!(groups_of(&vm, &user).contains("shared"));
    assert!(read_write_paths(&vm, &id).contains("/shared"));
    in_unit(&vm, &id, "echo kept > /shared/keep.txt").must("write /shared while enabled");

    let (pid, invocation_id) = (main_pid(&vm, &id), invocation(&vm, &id));
    ensure_on(&vm, &id, false, display).await;
    assert!(
        !groups_of(&vm, &user).contains("shared"),
        "the agent must leave group shared when sharing is disabled"
    );
    assert_eq!(
        exec(&vm, &["cat", "/shared/keep.txt"]).must("cat keep.txt"),
        "kept",
        "user data in /shared is never deleted"
    );
    assert_eq!(main_pid(&vm, &id), pid);
    assert_eq!(invocation(&vm, &id), invocation_id);
    in_unit(&vm, &id, "echo still >> /shared/keep.txt").must("running desktop keeps access");

    stop(&vm, &id).await;
    ensure_on(&vm, &id, false, display).await;
    assert_ne!(invocation(&vm, &id), invocation_id, "the unit restarted");
    assert!(!read_write_paths(&vm, &id).contains("/shared"));
    assert!(!groups_of(&vm, &user).contains("shared"));
    assert!(
        !in_unit(&vm, &id, "cat /shared/keep.txt").ok(),
        "read after disabling"
    );
    assert!(
        !in_unit(&vm, &id, "echo x > /shared/new.txt").ok(),
        "write after disabling"
    );
    assert!(
        !as_agent(&vm, &id, "ls /shared").ok(),
        "fresh process lists /shared"
    );
    assert_eq!(
        exec(&vm, &["cat", "/shared/keep.txt"]).must("cat keep.txt"),
        "kept\nstill"
    );

    stop(&vm, &id).await;
    ensure_on(&vm, &id, true, display).await;
    assert!(groups_of(&vm, &user).contains("shared"));
    assert_eq!(
        in_unit(&vm, &id, "cat /shared/keep.txt").must("read after re-enabling"),
        "kept\nstill"
    );
    in_unit(&vm, &id, "echo again > /shared/again.txt").must("write after re-enabling");
}
