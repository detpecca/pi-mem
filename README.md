# pi-mem

pi-mem 给 [Pi Coding Agent](https://github.com/badlogic/pi-mono) 加上跨会话的长期记忆。它会在每轮对话开始前找出相关记忆，在对话结束后提取值得记住的事实，并在后台整理重复或过期的内容。

记忆相关的模型调用走单独配置的工具模型，不占用当前对话模型。

## 它会记住什么

适合长期保留的信息，例如：

- 你的身份、偏好和常用工具
- 仓库约定，比如包管理器、提交语言、代码风格
- 需要跨多次会话继续的项目事项

它不会主动记住当前任务的临时细节，比如“正在改一个按钮”或某次报错原文。

你也可以直接说“请记住……”或“忘掉……”。插件会在用户明确要求时写入或归档记忆。

## 开始使用

### 1. 安装

```bash
pi install git:github.com/detpecca/pi-mem
```

只想先试用、不写入 Pi 配置时：

```bash
pi -e .
```

需要 Node.js 22.19 或更高版本。

### 2. 登录模型

在 Pi 里登录两类模型：

- **工具模型**：负责提取、去重、查询重写和整理。选一个便宜、快的非推理模型。
- **嵌入模型**：负责语义检索。默认是 `openai/text-embedding-3-small`，需要对应 provider 已登录。

工具模型和嵌入模型都可以和对话模型不是同一家。

### 3. 指定工具模型

启动 Pi 后执行：

```text
/memory model kimi-coding/k3.2-flash
```

把后面的 `provider/modelId` 换成你已登录、可用的模型。不要配推理模型，记忆任务会变慢。

查看当前状态：

```text
/memory
```

状态里应能看到工具模型、嵌入模型和已存记忆数量。

### 4. 试一次

对 Pi 说：

```text
请记住：这个仓库用 pnpm，提交信息用英文。
```

然后开一个新会话，问：

```text
这个仓库用什么包管理器？
```

如果配置正确，相关记忆会在回答前被自动带上。

## 日常怎么用

装好并设置工具模型后，一般不用额外操作：

1. 你发消息时，插件检索相关记忆并注入上下文。
2. 这一轮结束后，工具模型从对话里提取新记忆，或处理“忘掉……”这类请求。
3. 每天到设定时间后，插件会整理重复记忆，并归档过期的临时记忆。

自动检索不够时，可以让 Pi 调用 `memory_search`，或自己执行：

```text
/memory search 包管理器
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `/memory` | 查看开关、模型、记忆数量 |
| `/memory search <query>` | 搜索记忆 |
| `/memory add <text>` | 手动写入一条永久记忆 |
| `/memory list` | 列出最近的记忆 |
| `/memory forget <id 或描述>` | 按 id 前缀或描述归档记忆 |
| `/memory restore` | 查看归档 |
| `/memory restore <archiveId>` | 从归档恢复 |
| `/memory model [provider/modelId]` | 查看或设置工具模型 |
| `/memory embed [provider/modelId]` | 查看或设置嵌入模型 |
| `/memory rebuild` | 按当前嵌入模型重建向量 |
| `/memory sleep` | 立刻做一次记忆整理 |
| `/memory pause` / `/memory resume` | 仅在当前会话暂停或恢复 |
| `/memory on` / `/memory off` | 打开或关闭记忆 |

`/memory forget` 和整理操作会把记忆放进归档，不是立刻永久删除。归档可用 `/memory restore` 找回。

## 配置

配置文件：`~/.pi/agent/pi-mem.json`  
如果设置了 `PI_CODING_AGENT_DIR`，配置和数据库都在该目录下。

数据库：`~/.pi/agent/pi-mem/memory.db`

最小可用配置：

```json
{
  "toolModel": "kimi-coding/k3.2-flash",
  "embedding": {
    "provider": "openai",
    "model": "text-embedding-3-small"
  }
}
```

常用项：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `autoRetrieve` | `true` | 每轮开始前自动检索 |
| `autoSummarize` | `true` | 每轮结束后自动提取 |
| `toolModel` | 无 | `provider/modelId`。不设置时，自动提取和查询重写会跳过 |
| `embedding.provider` / `embedding.model` | `openai` / `text-embedding-3-small` | 嵌入模型。密钥复用 Pi 里该 provider 的登录 |
| `maxRetrievedMemories` | `5` | 每轮最多注入多少条记忆，范围 1 到 20 |
| `similarityThreshold` | `0.1` | 向量检索的最低相似度 |
| `queryRewriting` | `true` | 检索前用工具模型改写查询 |
| `sleep.enabled` | `true` | 是否做每日整理 |
| `sleep.dailyTime` | `"03:00"` | 每日整理的本地时间 |

更换嵌入模型后，运行 `/memory rebuild`，否则旧向量不能继续用于语义检索。

## 没有嵌入模型时

嵌入模型未登录或调用失败时，插件仍可工作：

- 记忆按文本保存
- 检索改用关键词匹配
- `/memory` 仍可手动添加、搜索、列出和归档

语义相近但用词不同的内容，关键词检索不如向量检索稳。嵌入恢复后，对已有记忆运行 `/memory rebuild`。

## 常见问题

**`/memory` 显示工具模型未设置**  
执行 `/memory model provider/modelId`。在此之前，自动提取不会运行。

**换了嵌入模型后检索变差，或状态提示需要 rebuild**  
运行 `/memory rebuild`。

**不想让当前会话读写记忆**  
用 `/memory pause`。整个插件关掉用 `/memory off`。

**记错了或想撤回**  
`/memory list` 找到 id，再 `/memory forget <id>`。需要时用 `/memory restore` 恢复。

## 开发

```bash
npm install
npm test
npm run check
```

本地加载：

```bash
pi -e .
```

## License

MIT
