# 本地模型能力同步 · dsh-local-model-capability-sync

一个 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）插件：把你本机推理服务上报的**上下文长度**、**输出上限**和**思考档位**同步进 `llm-pi-ai` 的模型配置里。服务端没有上报输出上限时，插件不写入 `maxTokens`，并会移除此前写入的兜底值，让 DSH/pi-ai 使用自己的输出上限回退。

换引擎、换端口、加载新模型之后，不用再手改 `cordis.patch.yml` 里那些数字。

适用于 Strata、Basalt、llama.cpp、LM Studio、Ollama、vLLM 以及任何 OpenAI 兼容的本地服务。

## 为什么需要它

DSH 0.3 的模型上下文窗口只从路由配置里读：设置页那个 `/v1/models` 探测只是填一份草稿，不落盘。所以你把服务端的 `n_ctx` 调大之后，新建会话或者重启 Harness 都读不到新值。

这个插件补上这一步：先向服务端问清它实际能提供多少，再只在数字真的不一样时，通过 DSH 的标准 `configEditor` 把结果写回 `llm-pi-ai`（走正常 Loader 流程，不直接改 YAML）。

## 功能

- **多地址**：在插件配置页逐行添加本机 API 地址，保存后持久化，重启 DSH 不用重填。
- **落盘三类字段**：
  - 上下文长度 → `contextWindow`
  - 输出上限 → `maxTokens`（仅在服务端上报时写入；未上报时移除插件此前写入的值）
  - 思考档位 → `reasoningEfforts`（`none` / `off` 写成 `off: null`）
- **地址写法宽松**：`127.0.0.1:8081`、`http://127.0.0.1:8081`、`http://127.0.0.1:8081/v1`、甚至带 `/models` 都能识别，会自动补全和归一。
- **按模型 id / name 匹配**：你填的地址即使和 provider 的 `baseURL` 不完全一致，只要模型 id / name 对得上，也会更新对应模型。
- **地址留空时自动跟随**：自动查询 `llm-pi-ai` 里 `baseURL` 是本机回环地址（`localhost`、`127.0.0.1`、`::1`）的 provider。
- **只在有差异时写入**：不会反复写配置；某个地址不可达只记日志，不影响其他地址。

## 安装

从 GitHub 安装（推荐）：

```sh
dsh plugin --profile <你的profile> add github:yzwyo/dsh-local-model-capability-sync
```

也可以在 **插件 → 添加插件** 的输入框里填 `github:yzwyo/dsh-local-model-capability-sync`。

桌面版（`desktop` profile）用命令行安装前，需要先完全退出 DeepSeek Harness；也可以直接走插件页的安装入口，不必退出。

要求 DSH `>=0.3.0-rc.2 <0.4.0`（见 `package.json` 的 `engines.dsh`）。

## 配置

1. 打开 **插件 → 本地模型能力同步 → 配置**。
2. 点 **＋ 添加地址**，填推理服务地址，例如：
   - `http://127.0.0.1:8081/v1`
   - `http://127.0.0.1:8081`
   - `127.0.0.1:8081`（自动补成 `http://127.0.0.1:8081/v1`）
3. 点 **保存**。**启动 DSH 或新建会话**时会自动同步；以后新增端口再回来加一行即可。

地址列表存在当前 profile 的 `cordis.patch.yml` 里，这个插件对应的 `config.endpoints` 下。

服务端 `/models` 上报了输出上限时，插件把该值（不超过上下文 − 8）写入 `maxTokens`；服务端没有上报时，插件不猜输出上限，保留显式的 `contextWindow`（例如 262144），删除此前由插件写入的 `maxTokens`，交给 DSH/pi-ai 的默认回退处理。这样既不会把一次回复卡在 32768，也不会让显式 `maxTokens` 占掉自动压缩的窗口预算。

可选的 `config.launcherRunDir`（默认空）填写 StrataDeck 启动器的 `run` 目录后，插件会把该目录里各 profile 的 `--max-context` 作为 `strata` 模型没有在线读取到时的回退值；留空则不读取任何启动器文件。

## 读取的字段

| 目标 | 依次尝试的服务端字段 |
|---|---|
| 上下文长度 | `context_length` → `max_model_len` → `limit.context` → `meta.n_ctx` |
| 输出上限 | `limit.output` → `max_tokens` → `meta.llamaswap.max_output_tokens`；都没有时**不写** `maxTokens`，并移除插件此前写入的值（交给 DSH/pi-ai 默认处理） |
| 思考档位 | `reasoning.supported_efforts` → `reasoning.efforts` → `reasoning_efforts` → `reasoningEfforts` → `supported_reasoning_efforts` → `capabilities.reasoning.efforts` → `meta.reasoning.supported_efforts` |

写回的档位键限定为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；服务端只给 `off` 或全是无法识别的档位时，不覆盖原配置。

## 触发时机与边界

- 插件加载（DSH 启动）和每次 `session/created`（新建会话）时运行；同一时刻只跑一次，并在上次结束后 1.5 秒内冷却。
- 服务端没列出的模型保持原配置不动。
- 写配置会重新加载 `llm-pi-ai` 行，**当时正在流式输出的模型请求可能中断**，插件不会重试它。
- 如果插件正好被热重载、且此刻需要写配置，DSH 禁止在 HMR 事务里嵌套写入，本次同步会推迟到下次新建会话或重启 DSH。
- 仅当配置了 `launcherRunDir` 时，StrataDeck 启动器的 `run/<profile>.json` 才作为 `strata` provider 未加载模型的回退来源（取其 `--max-context` 作为 `contextWindow`；启动器不提供输出上限，因此该来源同样不会写 `maxTokens`）。
- 运行日志：系统临时目录下的 `local-model-capability-sync.log`（超过 256 KiB 后停止追加）。

## 关闭插件后会怎样

同步停止，`llm-pi-ai` 里现有的数值保持不变。想手动维护这些数字，就把插件关掉。

## License

MIT
