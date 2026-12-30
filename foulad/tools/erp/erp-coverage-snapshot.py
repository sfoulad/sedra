#!/usr/bin/env python3
"""Writes the committed ERP capability snapshot (docs/erp-coverage-snapshot.json) from a checkout of sfoulad/sedra-erp.

Usage: python3 -I tools/erp/erp-coverage-snapshot.py <path to sedra-erp checkout> [--ref <git ref, default origin/main>] > docs/erp-coverage-snapshot.json

Reads the ERP sources with `git show <ref>:<path>` and parses them with the ast module: nothing is imported or executed, no network.
It lists what the ERP registers (report ids with their filters, event types, the HTTP methods); it classifies nothing. Classification
is the matrix's job (docs/erp-coverage-matrix.json). ERP updates the snapshot by asking Core to re-run this script against the ERP
commit that changed its capabilities (sfoulad/sedra-internal-contracts, contracts issue 39); the new commit sha is recorded in the file.
"""
import ast, json, subprocess, sys

def show(repo, ref, path):
    return subprocess.run(["git", "-C", repo, "show", f"{ref}:{path}"], check=True, capture_output=True, text=True).stdout

def const_names(tree):
    out = {}
    for n in tree.body:
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name):
            out[n.targets[0].id] = n.value
    return out

def ev(node, env):
    """Evaluates a set expression made of literals, names, `module.NAME` references (resolved by RESOLVE) and `|`."""
    if isinstance(node, ast.Name): return env[node.id]
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and RESOLVE: return RESOLVE(node.value.id, node.attr)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr): return ev(node.left, env) | ev(node.right, env)
    return ast.literal_eval(node)

RESOLVE = None

def main():
    global RESOLVE
    repo = sys.argv[1]
    ref = sys.argv[sys.argv.index("--ref") + 1] if "--ref" in sys.argv else "origin/main"
    def resolve(module, name):
        """A constant defined in another module of the ERP package, read with the ast module only."""
        return ev(const_names(ast.parse(show(repo, ref, "endpoint/sedra_erp/" + module + ".py")))[name], {})
    RESOLVE = resolve
    sha = subprocess.run(["git", "-C", repo, "rev-parse", ref], check=True, capture_output=True, text=True).stdout.strip()
    base = "endpoint/sedra_erp/"
    reports_src = show(repo, ref, base + "reports.py")
    rt = ast.parse(reports_src)
    rc = const_names(rt)
    core = sorted(ev(rc["REPORTS_CORE"], {}))
    needs_from = set(ev(rc["NEEDS_FROM"], {}))
    modules = list(ast.literal_eval(rc["EXT_MODULES"]))
    reports = [{"id": r, "module": "reports", "from_required": r in needs_from, "filters": []} for r in core]
    for m in modules:
        try: src = show(repo, ref, base + m + ".py")
        except subprocess.CalledProcessError: continue
        t = ast.parse(src)
        reg = const_names(t).get("REPORTS")
        if not isinstance(reg, ast.Dict): continue
        for k, v in zip(reg.keys, reg.values):
            name = ast.literal_eval(k)
            spec = {kk.value: vv for kk, vv in zip(v.keys, v.values) if isinstance(kk, ast.Constant)}
            frm = isinstance(spec.get("from"), ast.Constant) and spec["from"].value is True
            fl = spec.get("filters")
            filters = sorted(ast.literal_eval(kk) for kk in fl.keys) if isinstance(fl, ast.Dict) else []
            reports.append({"id": name, "module": m, "from_required": frm, "filters": filters})
    ev_src = ast.parse(show(repo, ref, base + "events.py"))
    env = {}
    for n in ev_src.body:
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id in ("LIFECYCLE", "OPENING_TYPES", "INVENTORY_EVENTS", "PO_EVENTS", "PURCHASING", "BANK_ALLOCATION", "TYPES"):
            env[n.targets[0].id] = ev(n.value, env)
    api = ast.parse(show(repo, ref, base + "api.py"))
    methods = sorted(f.name for f in api.body if isinstance(f, ast.FunctionDef) and any("whitelist" in ast.unparse(d) for d in f.decorator_list))
    snap = {
        "source": "sfoulad/sedra-erp", "ref": ref, "commit": sha,
        "reports": sorted(reports, key=lambda r: r["id"]),
        "event_types": sorted(env["TYPES"]),
        "http_methods": methods,
    }
    json.dump(snap, sys.stdout, indent=1, sort_keys=False)
    sys.stdout.write("\n")

main()
