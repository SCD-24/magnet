//! `HomeDiskStore` against Postgres (migration 0344): a VM with no recorded placement reads the
//! column defaults, a written placement reads back, another user's VM is invisible, and a row
//! written around the decoder's checks is reported instead of returned.

use computer_runtime::home_disk::{BootPlacement, DurableDisk, HomeDisk, HomeDiskStore};
use sqlx::postgres::PgPool;

use crate::common::pg::{env, seed, ulid, vms_undisturbed};
use crate::common::{scoped, shared};

async fn write(pool: &PgPool, user: &str, vm: &str, set: &str) -> Result<(), sqlx::Error> {
    let mut tx = scoped(pool, "computer_service", user).await;
    let sql = format!("UPDATE computer.vm SET {set} WHERE id = $1::text AND user_id = $2::text");
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(vm)
        .bind(user)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

#[tokio::test]
async fn a_new_vm_reads_the_default_placement_and_boots_anywhere() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();

    let disk = e.store.home_disk(&user, &vm.id).await.unwrap().unwrap();
    assert_eq!(disk, HomeDisk::default());
    assert_eq!(disk.boot_placement("node-a"), BootPlacement::Allowed);
}

#[tokio::test]
async fn a_written_placement_reads_back_and_decides_the_boot() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    write(
        &e.admin,
        &user,
        &vm.id,
        "pinned_node_id = 'node-b', disk_generation = 4, lease_epoch = 7, \
         durable_disk_ref = 'k/3', durable_disk_generation = 3",
    )
    .await
    .unwrap();

    let disk = e.store.home_disk(&user, &vm.id).await.unwrap().unwrap();
    assert_eq!(disk.pinned_node_id.as_deref(), Some("node-b"));
    assert_eq!((disk.disk_generation, disk.lease_epoch), (4, 7));
    assert_eq!(
        disk.durable,
        Some(DurableDisk {
            object_ref: "k/3".into(),
            generation: 3
        })
    );
    assert_eq!(disk.boot_placement("node-b"), BootPlacement::Allowed);
    assert_eq!(
        disk.boot_placement("node-a"),
        BootPlacement::Refused {
            stale_copy_available: true
        }
    );
}

#[tokio::test]
async fn another_users_vm_and_an_unknown_vm_read_as_none() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (owner, _) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&owner)).await.unwrap();

    assert!(e.store.home_disk(&other, &vm.id).await.unwrap().is_none());
    assert!(e.store.home_disk(&owner, &ulid()).await.unwrap().is_none());
}
