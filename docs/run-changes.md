# Run change snapshots

Mingle shows what a run changed by snapshotting the session folder before and after it. A snapshot covers tracked files and
untracked files that Git does not ignore. It never touches the index, refs or working files.

A snapshot is skipped, and the run says why, when:

- the folder is not a Git repository;
- there are more than 2,000 files, a file is over 10 MB, or the files add up to more than 100 MB;
- capture takes longer than 15 seconds, or files change while being read;
- there are submodules, unresolved merge conflicts, a nested repository or a special file.

Ignored files and files with sensitive names are left out, so a change to them does not appear.
