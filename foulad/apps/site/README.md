# Moved: the sedra.one corporate website

The source of the `sedra-site` Worker (sedra.one, www.sedra.one) moved with its history to the private repository
`sfoulad/sedra-marketing` on 2026-12-05 (owner decision; owner of that repository: the Sedra Marketing agent).

Do not deploy `sedra-site` from this repository. Deployment happens only from `main` of `sfoulad/sedra-marketing`.

Core still owns everything behind the front door: the Worker forwards `sedra.one/<address>` and `sedra.one/account`
unchanged to `sedra-sites` through the `STORES` service binding. The contract, pinned by tests there, is
`docs/ROUTING-CONTRACT.md` in `sfoulad/sedra-marketing`. Core's side of it:

- keep these first path segments reserved so no merchant can take them: `ar`, `privacy`, `terms`, `support`,
  `developers`, `health` (a new corporate page is reserved here first, then shipped there);
- `sedra-sites` keeps answering the unchanged requests it receives through the binding;
- sign-in pages keep linking to `https://sedra.one/privacy` and `https://sedra.one/terms`.

Rollback: revert the commit that removed this directory.
