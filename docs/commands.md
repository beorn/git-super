# Command reference

Every example uses `--repo /work/product` for the superproject. Run `git super <command> --help` for the full flag list.

Merge, and how push publishes submodule commits in order, are covered in [merge.md](merge.md).

## Global options

| Option                               | Meaning                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--repo <path>`                      | The superproject. Required for submodule-aware results. With it, only the commands on this page are accepted; without it, other commands run plain Git. |
| `--json`                             | Print one JSON result on stdout. Without it, stdout has Git-style output and stderr lists the repositories read.                                        |
| `--object-directory <abs>`           | Use this object directory. Needs an explicit absolute `--repo`.                                                                                         |
| `--alternate-object-directory <abs>` | Add an alternate object directory. Repeat it to add more, in search order. Needs `--object-directory`.                                                  |

Object directory paths must be unique, absolute, existing, readable directories. They must not contain the platform path-list separator (`:` on Unix, `;` on Windows) or line breaks.

```bash
git super --repo /work/product \
  --object-directory /work/product/.git/objects \
  --alternate-object-directory /stores/public-a/objects \
  --alternate-object-directory /stores/public-b/objects \
  status --porcelain
```

Without these flags, git-super clears any object routing inherited from the environment. The flags do not override the object store a retained submodule declares.

### Excluding submodules

`diff`, `status`, `merge-base`, `pull`, `merge`, `worktree add` and `worktree remove` accept `--exclude-submodule <path>`, repeatable. The path is literal and relative to the superproject root, and its nested submodules are excluded too. JSON results list excluded paths in `notCompared`; human output names each skip on stderr. An excluded submodule is skipped. It is not reported as clean.

Per command:

- `pull` accepts only excluded checkouts that are empty and uninitialized, or absent additions. Anything else is refused.
- `worktree remove` also requires the parent's identity and a surviving store. A store inside either deletion path is refused; external stores are left alone.
- `merge` accepts only an empty root-level submodule whose recorded commit is the same in HEAD, the target and their merge base.

### Failures

These fail with an error and never produce an empty result:

- missing or unreadable checkouts
- missing commit objects
- a commit that more than one repository could own

Removed submodules are listed as skipped. `pull`, `push` and `merge` refuse included submodules that were already recorded but were never initialized. `pull` and `merge` initialize newly added submodules at their exact recorded commits.

## diff

```bash
git super --repo /work/product diff --name-only <range>
git super --repo /work/product diff --stat <range>
git super --repo /work/product diff --patch <range>
```

Accepts `--diff-filter`, `--cached`, `-z` and `--component-base <ref>`. Each moved submodule is expanded into the files it changed. `--stat` and `--patch` include each moved submodule's own diff.

```json
{
  "consultedRepositories": [
    { "path": ".", "root": "/work/product" },
    {
      "from": "0123456789abcdef0123456789abcdef01234567",
      "path": "vendor/tool",
      "root": "/work/product/vendor/tool",
      "to": "89abcdef0123456789abcdef0123456789abcdef"
    }
  ],
  "deletedPaths": [],
  "notCompared": [],
  "paths": ["vendor/tool/src/index.ts"]
}
```

**Check `notCompared` before treating a diff as complete.**

- A removed submodule appears with `reason: "removed"`. It is not opened, and the other repositories are still compared.
- Missing submodule objects appear with `reason: "unreadable"`, with the repository, object IDs and the fetch command that fixes it. The CLI prints every such entry, then exits 2. The paths it could read stay in the partial result.

`--component-base <ref>` measures each moved submodule from the commit `<ref>` records for it, rather than from the old commit in the range. Use it to see only the changes a branch made.

### Already in the target

For one committed `A...B` comparison, a submodule entry may carry `targetComparison`:

- `{ kind: "at-target", target: "A", commit: "<root commit>" }`: the branch records the same submodule commit as `A`. Human output says `already in A`; path, NUL and native diff output are unchanged. This means "equal". It says nothing about who made the change.
- `{ kind: "unavailable", target: "A", commit: "<root commit>", error: "<cause>" }`: the extra read failed. The cause goes to stderr and into the JSON. Output and exit code are unchanged.

Only exact equality is labelled. A commit behind, ahead of or diverged from the target gets no label. Working-tree, `--cached`, two-dot and other forms get no label. Nested submodules compare against the commit their parent records in the target.

## status

```bash
git super --repo /work/product status --porcelain
git super --repo /work/product --json status --index-file /absolute/path/to/index
```

Shows tracked, untracked and staged changes in the root and in every checked-out submodule, with paths prefixed by the submodule path.

- `--index-file <absolute path>` is for Git hooks: it reads the index Git is about to commit. It applies to the root repository only; submodules use their own indexes. A relative or missing path is refused. JSON names the file in the root entry of `consultedRepositories`.
- `--removal` returns a removal verdict: exit 0 clean, 1 dirty (records as JSON), 2 a submodule's state is unknown.
- `--removal --stdin` checks many worktrees in one process: it reads absolute paths from stdin, one per line (NUL-terminated with `-z`), and writes one JSON line per path, in input order: `{path, exitCode, status, stderr}`. `exitCode`, `status` and `stderr` are exactly what `git super --repo <path> status --removal` would exit with, print and say. A path that cannot be read (not a worktree root, missing, or over the 30 s bound that covers all of that path's Git calls) gets `exitCode: 2`, no `status`, and the reason in `stderr`; the next path still runs. The command exits 0 unless the invocation itself is refused (`--stdin` without `--removal`, or with `--repo` or `--index-file`), which exits 2 and answers no path.

  ```bash
  printf '%s\n' /work/a /work/b | git super status --removal --stdin
  ```

- A retained component record has an optional `offRemote` explanation: `{record, reason}` uses the unchanged porcelain record and names its first blocker and cure. Human output prints the same reason on stderr.

`status --json` always includes two arrays:

- `submoduleProblems`: submodules that could not be read, each with `path`, `reason`, and `gitDir` when known. Status can exit 0 with problems listed: the root read worked, but those submodules stay unknown. A non-empty list blocks `worktree remove` even when `records` is empty. Human output names the problems on stderr.
- `uninitializedSubmodules`: checkouts that hold nothing -- the submodule directory is absent or empty AND no module repository survives at `<git-dir>/modules/<name>` -- also printed on stderr as `path: not checked out`. They are not reported as dirty and do not block removal. Two other shapes are `submoduleProblems` entries whose reason names the owning repository's own command, so nothing is lost: a directory that exists WITH contents (`move its files out of it, then run: git -C <owner> submodule update --init <path>`), and a checkout with no files whose module repository still exists (`deinit` and `rm -rf` both keep it, with local branches, unpushed commits and stashes: `re-attach it: git -C <owner> submodule update --init <path>`). Never `--recursive`.

## merge-base

```bash
git super --repo /work/product merge-base --is-ancestor <commit> <superproject-ref>
```

Finds which repository owns `<commit>`, then checks it against that repository's commit as recorded in `<superproject-ref>`. Exit 0 means yes and 1 means no. A failure to select or measure exits 2. A component pin its checkout does not hold is refused by name, with the exact fetch that lands it (`git -C <component> fetch --no-tags --no-recurse-submodules --no-write-fetch-head <remote> <pin>:refs/git-super/pins/<pin>`); a refusal never reads as a measured "no" (#31308).

## pull

```bash
git super --repo /work/product pull --ff-only [<repository> [<refspec>...]]
git super --repo /work/product pull --ff-only --dry-run
```

`--ff-only` is required. Steps:

1. Fetch and fix one exact root target.
2. Work out every initialized submodule's target commit without checking anything out, and fetch only missing commits.
3. In a partial (`blob:none`) clone, fetch the blobs each transition writes that the repository lacks, in one explicit fetch: lazy fetch stays off under an auth policy, so the checkout step would otherwise refuse.
4. Check every working-tree change before the first write.
5. Under a shared lock, recheck the remote ref and every repository's HEAD.
6. Fast-forward the root, then check out each changed submodule at its exact recorded commit. New submodules are initialized from the updated parent, reusing local stores where available.

With no arguments, pull uses the current branch's upstream. With a repository and no refspec, that repository supplies the same upstream branch. A branch with no upstream is an error; pull does not fall back to `origin/main`. If the root already has the target, pull keeps the root and its submodule commits as they are and says so.

- **Kept:** unrelated staged, tracked, untracked and ignored files.
- **Refused before the root moves:** a path the incoming change would overwrite.
- **Refused without merging, rebasing, stashing or forcing:** divergence, an unpublished detached submodule commit, a remote that changes during the pull, lock contention, missing objects.
- **Partial:** if Git fails after one repository has already changed, the result says `partial`, and later repositories say `not-run`.

`--dry-run` fetches and checks but changes no checkout, index or branch. Its result describes the plan at that moment only.

`--json` prints one `GitSuperResult` on success and on failure. Exit 0 is success; failed, partial and unknown results exit nonzero. Set `GIT_SUPER_PROGRESS=1` to print each phase to stderr as it starts.

Each repository entry whose transition was checked carries `transitionObjects`: how many objects step 3 fetched into it, `0` when it already held them all. A submodule the target adds has no transition and no count.

## push

```bash
git super --repo /work/product push [--recurse-submodules=check|on-demand|only|no] [<remote> [<refspec>...]]
```

| Mode              | Behavior                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `check` (default) | Each submodule commit newly referenced by the pushed root history must already be on one of that submodule's remotes. Then push the root refs.                                                   |
| `on-demand`       | Push missing submodule commits first, deepest first, then the root. They go to `refs/git-super/pins/<sha>`, or to the submodule's branch from `.gitmodules` when the root destination is `main`. |
| `only`            | Push the submodule commits and leave root refs alone.                                                                                                                                            |
| `no`              | Push only the selected root refs.                                                                                                                                                                |

Every source resolves to an exact object ID. Each destination's current remote value is read first and checked again under a shared lock.

- **Lease as recheck:** if every update for a repository carries an explicit lease, and the push is `--atomic` or updates one ref, the remote's own lease check replaces the recheck. A moved destination is reported as `destination-changed`.
- **Outcomes:** a clean push takes each ref's result from Git's `--porcelain` output. A failed push, or porcelain output that is missing, duplicated or unreadable, makes git-super read the remote instead.
- **Default refs:** with no refspecs, git-super asks Git for the configured default refs with a dry run, then pushes exactly those.

What `check` covers:

- It walks every parent of the newly published root commits, including submodule commits that a later commit removed again.
- Nested submodules use the previous parent commit as their starting point.
- An unchanged submodule is not checked.
- A submodule commit that a merge inherits from either parent is not new and is not checked.
- A commit seen on the named remote during this push also proves its ancestors are there.

Rules:

- `+` force refspecs and pattern refspecs are refused.
- `--force-with-lease=<full-ref>:<expected>` sets an explicit lease. An empty `<expected>` means the ref must not exist yet. Leases that would need a fetch first are refused.
- `:<destination>` deletes a ref only with an exact `--force-with-lease=<destination>:<expected-old-oid>`. An already deleted ref counts as done. Deletes and updates can share one atomic root push; each keeps its lease.
- `--atomic` applies within each single repository. **It never makes several repositories atomic.** A submodule can stay pushed when a later root push is rejected; the result then says `partial: true`.
- Hooks run unless you pass `--no-verify`. `--signed` and `-o/--push-option` pass through to Git.
- Hooks, credential helpers and remote helpers behave as in Git.
- A timeout, rejected hook, unreachable remote, unreadable response or a disagreeing post-push check is always an error.
- Selecting no refs is an input error.

## worktree add

```bash
git super --repo /work/product worktree add <path> <commit> [--reference <path>]
```

Creates a detached worktree at `<commit>` and checks out every submodule at the commit it records. Plain `git worktree add` leaves submodules as empty directories.

Submodules borrow objects from `--reference` if given, otherwise from the repository you run in. A commit the reference lacks is fetched from the submodule's own remote.

If anything fails after the worktree is created, git-super removes it again and exits nonzero with the reason. If that removal also fails, the result is `unknown`, names the path left behind, and prints the command that removes it. A commit with no `.gitmodules` works exactly like `git worktree add`, and the report says so.

The report goes to stderr:

```
worktree add /work/candidate at 0123456789abcdef0123456789abcdef01234567 (main): 3 gitlinks (2 borrowed, 1 fetched, 0 absent)
```

`borrowed + fetched + absent` equals the number of submodules:

- **borrowed:** already present in the reference
- **fetched:** downloaded, either into the reference or straight from the submodule's remote. A commit that was fetched and then borrowed counts as fetched.
- **absent:** no reference store was offered for it

`--json` prints one `GitSuperResult` with the path, requested and resolved commits, and those counts. Exit 0 is success; any failure exits nonzero. An unknown `worktree` subcommand exits 2 with usage.

## worktree remove

```bash
git super --repo /work/product --json worktree remove <path> --retain <directory>
```

Removes one registered, clean, unlocked linked worktree. Steps:

1. Check the root and every checked-out submodule with `status`. Dirty, locked, unreadable or unretained work is refused.
2. Copy the submodule Git data outside both deletion paths. Preserve its source manifest, normalize removable object dependencies, then record and verify the final copied bytes.
3. Print the proof on stderr, then run `git worktree remove --force`. The `--force` only overrides Git's refusal to remove worktrees with submodules; the checks above have already passed.
4. Compact each copied submodule Git directory: `git pack-refs --all`, drop `logs/refs/remotes/`, keep every local reflog, and rewrite the proof so `worktree retention verify` still matches. Ref values are compared before and after. If compaction fails, the removal still succeeds: refs stay intact, the proof is not rewritten (so a later verify refuses), the copy is kept, and the JSON says `compaction: { status, child, step }`.
5. Unregister nested linked checkouts that belonged to surviving submodule stores. Branch refs and the copy are not changed. A nested component worktree whose checkout sits outside `<path>` is removed through its own component store (then pruned) only when it is clean (untracked files included) and its HEAD is reachable from a ref that store keeps; otherwise the whole removal is refused by name and `<path>` is preserved. Report lines say `will remove (clean, contained)` or `blocks (<reason>)` per checkout.

Copies are never deleted automatically. Keep them at least until the proof's `retainUntil` date. Use a durable directory.

Component-custody validation releases the root writer lock during contents and witness proof while retaining the source and witness Git-directory writer leases. Before retention or removal, it reacquires the root lock and rechecks identities and component state. Added witness refs and fast-forwards are allowed; removed or rewound proof-time refs keep the worktree with an unknown custody result. Other object-store writers must honor those existing leases; native Git commands do not acquire them automatically.

Library removal or destroyed-worktree recovery without retained-copy custody preserves a module store when the existing inspection finds commits outside its compared remote default, existing archive refs and available tags.

The error names the store, count and owner value call: land, keep one real branch, or recorded delete. This path creates no archive refs; existing remote archive refs still count in the comparison.

The comparison does not prove absence of every other durable anchor. Explicit retained-copy removal follows its existing proof instead.

If unregistering a nested checkout fails, the command exits nonzero and names the state: the root is removed, and the nested registration is kept, already removed, or unreadable. Surviving paths are untouched. Library callers can retry with `store.recoverDestroyed(path)` from the surviving submodule repository.

Object links and borrowers:

- **New copies:** replace supported objects symlinks with private directories. Preserve loose objects and packs from removable donors, using hardlinks or a file copy across filesystems.
- **Canonical borrowing:** rewrite copied alternates to durable common stores only. Donor metadata stays unchanged. The copy still depends on those durable stores and their object-retention policy.
- **Integrity:** ordinary and destroyed-worktree copies receive connectivity checks; private copies keep full integrity checks. Both include index and reflogs and verify copied commit graphs.
- **Copied caches:** remove invalid copied commit graphs and verify again, without rewriting graphs. Final manifests describe the normalized bytes and have an empty `externalObjectStores` list.
- **Historical borrowers:** existing registrations under `<git-common-dir>/git-super-retained-borrowers` still protect copies that link into removable stores. New normalization does not alter old copies.
  - Later removal drops and names a registration only when the copy is gone or no longer depends on removable stores. Unreadable or unresolved custody preserves the lender.
  - Editing `manifest.json` alone does not prove independence. New registrations follow the final copied dependencies; durable borrowing retains its existing disposition.
- **Live borrowers:** a live submodule whose objects link into the worktree being removed blocks the removal, naming the checkout, module and target. git-super does not rewrite those links.

Other options:

- `--no-rehome` keeps a store that other stores borrow from, instead of moving their objects.
- `--preserved <ref>` lets a dirty store be removed only if `<ref>` resolves to a commit in that store.
- `--dry-run` reports every nested component worktree as `will remove (clean, contained)` or `blocks (<reason>)`. It looks at everything the removal looks at before its first write, refuses for the same reason, and writes and removes nothing.
- A component without a commit doesn't block when every file in it is the pinned one and its own store is empty.

### Retention commands

`worktree retention verify <entry> --root <dir>` checks an existing copy without changing it. `worktree private-store verify <store>` checks a private submodule store.

Artifact-directory aliases resolve before any proof write. An alias into retained custody is rejected; an external alias reports and writes to its canonical directory. Unresolvable or inaccessible ancestors report incomplete proof with the offending path.

`worktree retention compact --root <dir>` compacts existing copies and rewrites their proofs. Pass `--dry-run` to report the proposed compaction without writes.

```bash
git super --repo /work/product --json worktree retention enroll --root /backups/retained --common /work/product/.git
```

`worktree retention enroll` requires both `--root <directory>` and `--common <directory>`. By default it reports a dry-run plan without writes.

`--apply` recomputes the plan under the common writer lock, then writes borrower registration pointers under `<common>/git-super-retained-borrowers`. It leaves copies and manifests unchanged.

JSON includes each entry's classification and the proposed pointers. JSON and human output report excluded dangling alternate targets and gone copies, with their paths, targets and reasons.

Enrollment exits 0 when the report is complete and 1 when incomplete, including refused entries, inspection errors or bounds reached. Enrollment, verification and compaction results do not authorize removal.

```bash
git super --repo /work/product --json worktree retention retire /backups/retained/entry \
  --root /backups/retained --common /work/product/.git \
  --namespace /work --namespace /backups/retained --artifact-dir /work/audit/entry
```

`retire` requires one canonical direct-child entry, its retained root, the Git common directory, every managed namespace root, and an external durable artifact directory. Existing manifests, positive surviving custody, and existing common/owner lease files are required. Missing or held leases keep the entry; this action creates no lease paths and rewrites no certified entry bytes.

The action emits preliminary and held proofs, compares their identity, manifest, contents, custody and estate facts while holding the existing leases, then removes only the selected entry and its exact unchanged registry pointers. Supported writers must use the existing leases; other writers require quiescence. It never unlocks a lender. Legacy or incomplete records stay kept until native evidence can establish their missing facts.

Verify and retire exclude a dangling alternates line (its resolved path does not exist) from the estate by name instead of ending the pass: a missing path lends nothing. Exclusion is per line; the same file's resolvable lines still count as loans, and any other unreadable or non-directory target still makes the estate unknown. Each excluded line is listed under `coverage.excluded` with its file, line and reason. A store holding one is never a custody witness, and a candidate whose own store holds one is kept as broken.

JSON is the existing `GitSuperResult`: proof paths are in `detail.paths`, with the held certificate in `detail.evidence`. A kept row names `legacy-unrecorded`, `incomplete`, `unexpired`, `borrower`, `identity-unknown`, `custody-unknown`, `lease-missing`, `lease-held`, or `census-shifted`. Exit 0 means retired; 1 means kept; 2 means failure or uncertain/partial state. A failure after deletion reports the entry's actual state and any failed pointer path with `partial:true`; no deletion retry or rollback is attempted.

`git super worktree retention retire-batch <entries...> --root <retained-root> --common <git-common-dir> --namespace <managed-root> --artifact-dir <external-evidence-dir>` shares one estate scan across the exact selected entries. Repeat `--namespace` for the complete managed estate. It defaults to a dry run; `--apply` enables deletion after lease-held revalidation. Before a copy goes, every commit it knows must be reachable from the target branch, a pin or a name under `refs/archive/` in the store that stays: `--apply` gives the others such a name and reads them back, the dry run lists them. Anything that can't be read or kept keeps the copy. The batch scan alone allows 300,000 alternates files and 15 minutes. Other entry gates retain their existing bounds.

Repeat `--borrower-namespace <path>` to cover additional borrower roots in the preliminary and lease-held proofs. A missing root makes the proof incomplete. `.retired` ageing remains confined to the managed `--namespace` roots.

JSON reports `apply`, scan timing and exclusions, owner counts, the lease window and each entry's outcome and reason. An object directory with no proved Git owner is reported and skipped, never deleted and never a reason to stop the batch: every such path is written to `<artifact-dir>/owners/unproved.txt` with the allocated bytes it holds, the selected entries that borrow objects from one are kept and listed with the path they depend on in `owners/identity-unknown-entries.txt`, and the batch continues with the proved entries. Human output names each entry and measured lease holds. An inactive owner needs an observed absent worktree path from its retained manifest or linked-worktree gitdir, rechecked before deletion. A live owner without an existing lease keeps its alternates-connected entries. Borrowers retire before their lenders; a kept borrower also keeps its lenders, and cyclic dependencies stay kept. Each invocation uses at most one lease window. If its budget expires, remaining entries stay kept and a subsequent invocation scans afresh. A changed estate ends the batch; completed deletions are never retried. Exit 0 means the complete report is available, including kept entries; 2 means the batch stopped or a deletion failed. Missing roots or required namespace/evidence options are reported by name, never treated as empty results; evidence directories are created when needed.

Bulk deletion removes the manifest first. An interrupted remainder has no manifest and stays outside later automatic expired-store selection. The delta detects unleased writers' changes before the held window; a new borrower added without a lease during that window is outside the reused scan's detection.

## gitlink write

```bash
git super --repo /work/product gitlink write <path> <commit>
```

Sets one existing submodule's commit in the index. It does not move the checkout, fetch, add a path, or decide whether the commit should change.

The path must already be a submodule. The commit must exist in its checkout or in its repository under the superproject's Git directory. A missing path, repository or commit is an error naming the repository, path, object ID and fix.

The write takes the shared lock and reads the entry back before reporting success:

- **Unknown:** the readback fails or does not match. The command exits nonzero.
- **Failed and partial:** the lock cannot be released after the write.

`--json` prints the same `GitSuperResult` as the `writeGitlink` library function.

## submodule prepare

```bash
git super --repo /work/product --json submodule prepare <root-commit> --remote <remote-name-or-url>
```

Creates a Git directory for each direct submodule of `<root-commit>`, without cloning, fetching or checking out. Both arguments are required. Submodules come from that commit's tree and `.gitmodules`, never from the checkout. `--remote` resolves relative submodule URLs.

It needs:

- a readable root and commit
- a remote name or URL
- a writable Git directory

Each store is created at the usual `modules/<name>` location under the shared lock. Stores that already exist keep their configuration. JSON lists `submodules`, each with `name`, `path`, `gitlink`, resolved `url` and absolute `gitdir`. New stores are `updated`, existing ones `unchanged`. A commit with no submodules returns `submodules: []`.

Errors:

- an unresolved root, a malformed `.gitmodules`, an unsafe location, or a broken existing store
- a later failure keeps the stores already made and reports them as partial

The stores work with a later `git submodule update`.

Prepare covers one level. For the next level, run it again with the returned `gitdir` as `--repo`, its `gitlink` as the commit, and its `url` as `--remote`. The parent commit must already be in that store. Fetch the exact child commits into the new stores before checking out.

When merge finds missing nested stores, it stops before changing the root and reports `nested-store-missing`. The report names each missing store at the first missing level, with paths and exact commits, and prints the `submodule prepare` and fetch commands to run. Run them and retry; a deeper missing level shows up in the next round. If the parent's remote cannot be confirmed, the error says so instead of guessing commands.

## observe

```bash
git-super super observe --protocol=1 < captured-root.json
```

`git super observe --protocol=1` also works. It reads one UTF-8 JSON document from stdin, in the root repository, and reports which current submodule tips are not explained by a captured root state.

```json
{
  "version": 1,
  "root": {
    "remote": "https://example.org/team/product.git",
    "targetRef": "refs/heads/main",
    "targetOid": "<full root OID>"
  },
  "checked": [
    {
      "mergeOid": "<checked merge OID>",
      "recordRef": "refs/changes/main/example",
      "recordOid": "<captured record OID>"
    }
  ],
  "fence": {
    "prefixes": ["refs/changes/main/"],
    "refs": [{ "ref": "refs/changes/main/example", "oid": "<captured record OID>" }]
  }
}
```

Input:

- The caller lists every advertised ref under each prefix, including refs it does not recognize.
- Each checked record must match that list.
- With empty lists, it still examines current direct-submodule tips.
- Submodules hosted outside the root's namespace are skipped. A local path cannot establish that namespace.

A tip counts as explained only by the captured root's commit for it, or by the published source of a current checked merge. The expected old value does not count.

Each read is attempted once. After all submodule reads, the root's advertised refs must still match the captured target and refs. Only then does stdout get `{version:1,outcome,message,notices:[{id,text}]}`. Notice IDs are stable strings, and the text is complete wording for people.

| Exit | Outcome                                    |
| ---- | ------------------------------------------ |
| 0    | `observed`, including an empty observation |
| 2    | `invalid`                                  |
| 3    | `changed-during-read`                      |
| 4    | `unavailable-transport`                    |

Any outcome other than `observed` carries no notices. These exit codes apply to this protocol only.

It may prepare and fetch into the existing submodule stores. It writes no caller refs, `FETCH_HEAD`, worktrees or remote refs. The caller owns timing, deadlines, evidence retention and notice delivery.
