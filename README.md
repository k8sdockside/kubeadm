# kubeadm for K8s Dockside

<!-- markdownlint-disable-next-line MD033 -->
<img src="docs/kubeadm.png" alt="kubeadm" width="150" />

A [K8s Dockside](https://github.com/k8sdockside/k8sdockside) plugin for clusters
made with [kubeadm](https://kubernetes.io/docs/reference/setup-tools/kubeadm/),
where running and upgrading the control plane is your own job.

It answers:

- Is the control plane well, and how much of it can I lose?
- Which version can I go to, and what do I run on which node, in what order?
- What stops a drain?
- Which settings would the next upgrade quietly undo?

## What it shows

### Overview

- **The cluster, drawn:** the shared address, each control plane with its API
  server, controller manager, scheduler and etcd, which one leads, and the
  workers.
- **What etcd can take:** how many members are ready, and how many more can go.
- **Needs attention:** nodes and parts that are down, version pairings
  Kubernetes does not support, an etcd database near its limit, and kubelet
  certificates that were not renewed.
- **Graphs** of API requests, latency and errors, and etcd's latency and size.

### Upgrade

- **Where you are**, among the versions that still get fixes, and where kubeadm
  can take you: the newest patch, or the next minor version.
- **Before you start:** nodes, etcd, APIs in use that the new version removes,
  flags that would be lost, and disruption budgets that stop a drain. Also the
  command for an etcd snapshot.
- **Node by node:** the exact commands for each node, for apt or dnf, in the
  order the Kubernetes documentation gives. The page reads the cluster while
  you work, and each step ticks itself off when it has taken effect.
- **A terminal on the node:** a button at each step opens an SSH session in the
  dock. The app shows the command and asks first. Set the user, port, key and
  jump host for the cluster, and another address or user for a single node.
  From K8s Dockside 0.3.1 you can also change the command itself before it runs.

### Control plane

- **What the next upgrade would undo.** `kubeadm upgrade` writes the static pod
  manifests again from the `kubeadm-config` ConfigMap. A flag added to a manifest
  by hand, such as OIDC or audit logging, is gone afterwards. The page names
  those flags and writes the configuration that keeps them.
- **Out of step:** flags that differ between control planes, and settings in
  `kubeadm-config` that no control plane runs with yet.
- **Every flag**, and who set it.
- **Certificates:** how long they last, and the commands to check and renew them.

## What it cannot see

The app talks to the Kubernetes API, and kubeadm works on the machines. So:

- It never runs the upgrade's commands. You copy them and run them yourself.
- It cannot read when the control plane's certificates expire. It shows how long
  they last and how to check.
- On a worker, nothing shows that `kubeadm upgrade node` has run. That step ticks
  together with the kubelet's.
- It does not know about files passed to `kubeadm upgrade --patches`. A flag they
  set is listed as one that would be lost.
- Of the flags kubeadm sets itself, it knows the right value of only a few, such
  as `bind-address`. A change to another one shows only when the control planes
  differ.

It only reads the cluster, and never reads Secrets.

## What it needs

- To read nodes, and pods and ConfigMaps in `kube-system`. The Upgrade page also
  reads all pods and disruption budgets, to see what stops a drain. Without
  some of these, the pages say what they could not check.
- A metrics source that scrapes the API servers, for the graphs and for
  deprecated APIs.
- Lookups of GitHub releases, for the versions you can go to. The app asks for
  them. Where that is not possible, you can type the version in.

- For terminals, the desktop app, an `ssh` on your machine and SSH access to the
  nodes. What you do not set comes from your `~/.ssh/config`. Without these the commands
  are still there to copy.

The app has a shell on nodes that needs no SSH, but it is the wrong one for an
upgrade. It runs in a pod, through the API server and the kubelet, so it can drop
when the upgrade restarts either. `kubectl drain` also refuses to go on while that
pod is on the node.

## Installing

In K8s Dockside, go to **Settings → Plugins → From a repository**:

```text
https://github.com/k8sdockside/kubeadm.git
```

It needs K8s Dockside 0.1.36 or newer.

## Working on it

```sh
npm install
npm run build     # src/ -> ui/ (committed: the app runs it as it is)
npm run watch     # rebuild on every change
npm run preview   # every page, live, against fixtures: open preview/index.html
npm run check     # typecheck, unit tests, and ui/ against a fresh build
```

To try it in the app, use **Settings → Plugins → Watch another folder**, point
it at this checkout, and press **Reload** after each build.

| | |
| --- | --- |
| `plugin.json` | the manifest: views, charts, and the kinds the pages read |
| `src/model/` | versions, the cluster, flags and the upgrade plan, with tests |
| `src/ui/` | the pieces pages are built from |
| `src/pages/` | one `.ts` and one `.html` per page, plus `render.test.ts` |
| `src/fixtures.ts` | the clusters the tests and the preview draw |

## Credit

The kubeadm logo is by the Kubernetes project, from
[kubernetes/kubeadm](https://github.com/kubernetes/kubeadm/tree/main/logos), and
is used here only to say what the plugin is for. The plugin is not affiliated
with or endorsed by the Kubernetes project.

Apache 2.0. See [LICENSE](LICENSE).
