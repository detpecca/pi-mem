# pi-mem

Pi Coding Agent 的长期记忆包。机制参考 Alma：回合前检索、回合后提取、向量去重、睡眠整理。记忆相关的 LLM 调用走单独配置的工具模型，不占用当前对话模型。

## 安装

```bash
pi install git:github.com/detpecca/pi-mem
```

临时试用：

```bash
pi -e .
```

## 配置

配置文件：`~/.pi/agent/pi-mem.json`（可用 `PI_CODING_AGENT_DIR` 改 agent 目录）。

```json
{
  "enabled": true,
  "autoRetrieve": true,
  "autoSummarize": true,
  "maxRetrievedMemories": 5,
  "similarityThreshold": 0.1,
  "queryRewriting": true,
  "toolModel": "openai/gpt-4o-mini",
  "embedding": {
    "provider": "openai",
    "model": "text-embedding-3-small"
  }
}
```

- `toolModel` 必须设置。查询重写、提取、去重、删除确认、临时记忆清理和睡眠第三层都用它。不要配推理模型。
- `embedding` 默认为 `openai/text-embedding-3-small`。密钥复用 Pi 里该 provider 的认证。
- 未设置工具模型时，自动提取和查询重写会跳过，检索仍可用。
- 嵌入不可用时，记忆按文本保存，检索回退到关键词。

更换嵌入模型后运行 `/memory rebuild`。

## 命令

- `/memory` 查看状态
- `/memory search|add|list|forget`
- `/memory model [provider/modelId]`
- `/memory embed [provider/modelId]`
- `/memory rebuild`
- `/memory sleep`
- `/memory pause|resume|on|off`
- `/memory restore [archiveId]`

## 工具

- `memory_search`：补召回相关记忆
- `memory_operate`：仅在用户明确要求记住或忘记时使用

## 开发

```bash
npm install
npm test
```
