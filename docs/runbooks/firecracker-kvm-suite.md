# Firecracker suite on a KVM host

The suite in `services/computer-runtime/tests/driver_firecracker.rs` boots real Firecracker VMs. It is
the acceptance run for [#9](https://github.com/SCD-24/magnet/issues/9).

It is built only with the cargo feature `firecracker-it`, so `pnpm gate` never compiles it and never
counts a skipped test. With the feature on, a missing `/dev/kvm`, image or variable fails the test. It
never skips.

## What it covers

| File                              | Cases                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/common/driver_contract.rs` | start, pause, resume, hibernate, restore, archive, reset, stop, destroy, abandoned start. The same cases run on the fake driver in the gate |
| `tests/driver_firecracker.rs`     | restore after a driver restart, no network card in the guest                                                                                |
| `driver_firecracker/fallback.rs`  | a damaged `vmstate` is quarantined and the VM cold-boots; an expired identity cold-boots                                                    |
| `driver_firecracker/markers.rs`   | `/home` and Chromium profile markers after restore, reset and fallback; guest clock and boot id after a restore                             |
| `driver_firecracker/timing.rs`    | resume under 3 s and restore under 20 s, both with 4 desktops, and every wake phase in the metrics                                          |

Not covered:

- **Cold wake under 5 s at 4 desktops.** It needs the compressed snapshot from object storage and the
  UFFD page server ([#6](https://github.com/SCD-24/magnet/issues/6)). The driver does not use them yet;
  it loads an uncompressed memory file from local disk. The restore test prints its time, but that is a
  different path and does not count as the cold wake.
- **A damaged memory file.** Only `vmstate` is damaged.
- **An identity that expires during a real long hibernation.** The test rewrites the recorded expiry.

## Prerequisites

- x86_64 Linux with `/dev/kvm` readable and writable by your user: `test -r /dev/kvm -a -w /dev/kvm`.
- About 6 GiB of available memory. The marker and timing tests boot one 4 GiB guest each.
- About 30 GiB of free disk for the build, the image and the VM state. Of that, about 12 GiB must be free
  on the disk that holds `/var/tmp`, where the VM state goes. This is worked out from the code, not
  measured: the archive tests briefly hold two copies of the 4 GiB root disk, the 1 GiB volume and 256 MiB
  of memory. If `an_abandoned_start_leaves_no_vmm` has to retry, it can hold up to five root disks: up to
  20 GiB, plus their nearly empty volumes.
- The Rust toolchain from `rust-toolchain.toml`, plus `openssl`, `mkfs.ext4`, `e2fsck` and GNU `dd`.
- The image build tools listed in [`deploy/agent-vm/firecracker/README.md`](../../deploy/agent-vm/firecracker/README.md).

Root is needed only for the jailed run and its cleanup. The jailed run also needs `ip` (iproute2).

## 1. Build an image with a throwaway key

The guest runs commands only when the key set is signed by the root key baked into the image. The suite
signs with that private key, so use a throwaway key and image. Never use a staging or production key.

```sh
export IT_DIR="$HOME/magnet-it"
mkdir -p "$IT_DIR"
(umask 077 && openssl genpkey -algorithm ed25519 -out "$IT_DIR/root.pem")
KEYSET_ROOT_KEY_PEM="$IT_DIR/root.pem" OUT="$IT_DIR/image" VM_IMAGE_VERSION=it \
  AGENT_VM_IMAGE=magnet/agent-vm:it scripts/agent-vm-image.sh
```

`AGENT_VM_IMAGE` keeps the throwaway key out of the default local tag, `magnet/agent-vm:firecracker`.

Build the image from the commit under test, so the daemon in the guest matches it. If your shell
exports `KEYSET_ROOT_PUBKEY`, unset it first: it wins over the PEM file.

## 2. Run

`TMPDIR` holds the VM disks and memory files. Create a directory only you can read:

```sh
mkdir -m 700 /var/tmp/mit
findmnt -no FSTYPE,OPTIONS -T /var/tmp/mit
```

- **Path length: at most 22 bytes.** The driver refuses a socket path over 107 bytes, and the suite adds
  85 bytes to `TMPDIR`: `/.tmpXXXXXX/state/firecracker/<26-character VM id>/root/run/vsock.sock_4243.tmp`.
  `/var/tmp/mit` is 12 bytes. A directory under `$HOME` is often too long.
- **Real disk.** Use the disk you want to measure, not `tmpfs`. For a jailed run the options must not
  include `nodev` or `noexec`.
- **If `mkdir` says the directory exists,** and it is not from your own earlier run, use another short path
  here and in the steps below.

```sh
export TMPDIR=/var/tmp/mit
export FIRECRACKER_IT_BIN="$IT_DIR/image/bin/firecracker"
export FIRECRACKER_IT_IMAGE_DIR="$IT_DIR/image"
export FIRECRACKER_IT_IMAGE=it
export FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM="$IT_DIR/root.pem"

(
  set -o pipefail
  cargo test --locked -p computer-runtime --features firecracker-it --test driver_firecracker \
    -- --test-threads=1 --nocapture 2>&1 | tee "$IT_DIR/result.log"
)
echo "exit status: $?"
```

Without `pipefail` the status would be that of `tee`, which is 0 even when a test fails.

Keep `--test-threads=1`. Five tests boot a 4 GiB guest each. In parallel they can use up the host's
memory, and the kernel may then kill other processes on the host. It also makes the timings meaningless.

Run part of it by name, for example `-- --test-threads=1 --nocapture timing::`.

| Variable                             | Meaning                                                              |
| ------------------------------------ | -------------------------------------------------------------------- |
| `FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM` | Required by `markers` and `timing`: the PEM the image was built with |
| `FIRECRACKER_IT_GUEST_MEM_MIB`       | Optional, 4096: guest memory in `markers` and `timing`               |
| `FIRECRACKER_IT_MEM_MIB`             | Optional, 256: guest memory in the other tests                       |

The other variables, including those for the jailer, are in the
[computer-runtime README](../../services/computer-runtime/README.md).

### Jailed run

The test is then a root process. Do this only on a throwaway test host, never on a shared, staging or
production machine. In the same shell, from the repository root:

```sh
IT_TEST=$(cargo test --locked -p computer-runtime --features firecracker-it --test driver_firecracker \
  --no-run 2>&1 | sed -n 's/.*(\(.*driver_firecracker-[0-9a-f]*\)).*/\1/p')
(
  set -o pipefail
  test -x "$IT_TEST" && sudo env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
    TMPDIR="$TMPDIR" \
    FIRECRACKER_IT_BIN="$FIRECRACKER_IT_BIN" \
    FIRECRACKER_IT_IMAGE_DIR="$FIRECRACKER_IT_IMAGE_DIR" \
    FIRECRACKER_IT_IMAGE="$FIRECRACKER_IT_IMAGE" \
    FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM="$FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM" \
    FIRECRACKER_IT_JAILER="$IT_DIR/image/bin/jailer" \
    FIRECRACKER_IT_JAILER_UID=10240 FIRECRACKER_IT_JAILER_GID=10240 \
    "$IT_TEST" --test-threads=1 --nocapture 2>&1 | tee "$IT_DIR/result-jailed.log"
)
echo "exit status: $?"
```

`env -i` gives the root process only the variables listed here, so credentials in your shell stay out of
it. Add any optional variable you need to the list. Do not use `sudo -E` instead: `TMPDIR` can get lost,
because glibc removes it when a setuid program such as `sudo` starts. Use a uid and gid that no account on
the host has.

## 3. Read the result

- A pass is `exit status: 0` and this line, with exactly these counts:
  `test result: ok. 20 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out`. A run of part of the suite
  is not a pass. Update the 20 here when you add or remove a test.
- `TIMING` lines give the measured times. The clock starts at the wake call and stops when every desktop
  has drawn a new frame. It includes the guest command that detects the frame, so it reads slightly high.
- `restore fell back to a cold boot` lines carry the real Firecracker error text of the fallback tests.
- `guest kernel:` lines give the kernel version, for the kernel bump in
  [#22](https://github.com/SCD-24/magnet/issues/22).

Attach `result.log` to the pull request or to #9, with the commit sha, the host's CPU and memory, and the
disk type.

## 4. If it fails

| Message                                                   | Cause                                                                                                                                                            |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/dev/kvm is not usable read-write`                       | No KVM, or your user is not in the `kvm` group                                                                                                                   |
| `the image was built with another key-set root`           | The PEM is not the one from step 1                                                                                                                               |
| `socket path of vm … is N bytes, over 107`                | `TMPDIR` is longer than 22 bytes. Use a shorter path, see step 2                                                                                                 |
| `the guest daemon has no ListInterfaces`                  | The image is older than the code. Build it again                                                                                                                 |
| Fallback test: `restore` returns a `/snapshot/load` error | Firecracker's error text is not in `REJECTED_SNAPSHOT` (`src/driver/firecracker/api.rs`). Report the text: production would not fall back for this damage either |
| A `TIMING` limit is missed                                | Check that the host was idle and `TMPDIR` is not on a slow disk, then report the number. Do not raise the limit                                                  |

Each driver error is logged with its `vm_id`. State is under `TMPDIR` and is deleted when a test ends.

## 5. Clean up

A crashed run can leave processes, network namespaces and files behind. Other Firecracker VMs on the host,
such as those of a running Magnet stack, look the same by name. Never stop a process because it is called
`firecracker`, and never delete a namespace because it starts with `mgn-`: a live Magnet stack uses that
prefix too.

Make sure no run of the suite is in progress, and do these steps in order. The first two find leftovers
through the files in `/var/tmp/mit`, so delete that directory last.

1. After an unjailed run, list the suite's processes. Their API socket is under the suite's directory:

   ```sh
   pgrep -af -- '^[^ ]*firecracker --api-sock /var/tmp/mit/'
   ```

2. After a jailed run, list the suite's processes and namespaces. A jailed process shows only
   `/run/api.sock`, so this compares its root directory with the suite's VM directories:

   ```sh
   sudo bash -s /var/tmp/mit <<'EOF'
   for root in "$1"/.tmp*/state/firecracker/*/root; do
     [ -d "$root" ] || continue
     for proc in /proc/[0-9]*; do
       [ "$proc/root" -ef "$root" ] && echo "process ${proc#/proc/} $root"
     done
     id=$(basename "$(dirname "$root")" | tr '[:upper:]' '[:lower:]')
     [ -e "/var/run/netns/mgn-$id" ] && echo "namespace mgn-$id"
   done
   EOF
   ```

3. Stop only the listed processes with `kill <pid>`, with `sudo` after a jailed run. Then delete only the
   listed namespaces with `sudo ip netns del <name>`. Repeat the listing until it is empty.

   `ip netns list` may still show `mgn-` namespaces whose files are gone. Nothing then tells the suite's
   from a live stack's, so leave them, unless no Magnet stack runs on this host.

4. Copy the result logs you want to keep, then delete the files and the image. After a jailed run some
   files belong to root, so use `sudo rm`:

   ```sh
   rm -rf /var/tmp/mit "$HOME/magnet-it"
   docker image rm magnet/agent-vm:it
   ```

   Use your own engine if you set `CONTAINER_ENGINE`.
