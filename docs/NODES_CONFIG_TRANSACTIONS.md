# 节点清单与邀请码写入事务

节点清单与邀请码管理分为两种运行模式：

## 1. 受管 Brain 模式（单机 `--local` 与多副本 Raft 集群）

- 在具备 `nodes-registry-v1` 能力的 `brain-service` 下，节点清单（`Nodes`）与引导邀请码（`BootstrapInvites`）直接由 **Raft 唯一权威状态机复制**（`GET /v1/nodes-registry`、`POST /v1/nodes-registry/{upsert,delete,invites,import,replace}`，其中 `replace` 以 `expectedNodesVersion` CAS 原子提交完整节点清单与邀请码变更）。
- `ManagedBrainHost` 在开启执行门（`runtime.open()`）之前从 Raft 预热节点清单并通过 `setNodesConfigProvider` / `setNodesConfigMutator` 挂载同步投影缓存，同时订阅 `/v1/applied` 的 `"nodes"` / `"snapshot"` 事件保持实时同步。
- 首次启动且 Raft 节点表为空（`!NodesMigrated && len(Nodes) == 0`）时幂等导入本地 `nodes.json` 并永久置位 `NodesMigrated = true`；此后即使删光所有节点，重启或切主也绝不会从陈旧本地文件复活幽灵节点。
- 节点注册（`/register`）在 Raft 状态机内执行常量时间 token 校验（防同名节点劫持）并保留既有 `approval` 标志。

## 2. 独立模式（`--gateway-only` 与独立 `gateway-bootstrap`）

- 不挂载 Raft provider 时，回退至本地 `nodes.json` 原子事务：取得跨进程锁 → 重新读取并校验文件 → 修改 → 同目录唯一临时文件写入（`0600`）→ 原子替换 → 释放锁。
- 跨进程锁由 `control-plane/gateway/os-lock.ts` 与 `node-agent/gateway-bootstrap/lock_*.go` 共享，采用**零 TCP 端口的平台原生 OS 锁**（Linux 抽象 Unix socket、Windows 首实例命名管道、macOS 原子 `link(2)` + Unix socket 活体探针），进程崩溃后由内核自动回收锁句柄，无需人工清理残留锁文件。
- 为保护旧版升级兼容性，若磁盘仍残留历史上遗留的 `<nodes.json>.lock` 目录，写入者会拒绝自动删除并报错提示先停用旧版写入者后再人工核查清理。
