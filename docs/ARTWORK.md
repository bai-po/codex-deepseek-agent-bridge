# 图标来源与制作

插件图标是透明背景的三人 Q 版插画。GPT 娘和 DeepSeek 娘沿用此前选定的双人图标造型，Gemini 娘依据用户提供的「Gemini 完蛋了」表情包绘制。

- GPT 娘参考：用户提供的白发紫眼龙娘图片，以及 https://github.com/weit0529/gpt-pet 。保留龙角、白发和结形发饰。
- DeepSeek 娘参考：用户提供的蓝发鲸鱼女仆图片。保留鲸鳍耳、鲸尾、女仆头饰和鲸鱼围裙图案。
- Gemini 娘保留紫色长卷发、双侧发髻、紫瞳、内侧带白绒的猫耳和紫色猫尾。金边蓝紫四芒星发饰带有垂坠小星，服装采用深紫色、金边和白色荷叶边。

Gemini 位于上方中央，GPT 位于左下，DeepSeek 位于右下。三人微笑着各持一个对话气泡，三个气泡在中央重叠。

本项目 MIT 许可证适用于项目代码。角色参考图的权利归各自权利人，私有参考图由提供方保管。图标为社区创作，与 OpenAI、DeepSeek 和 Google 均无官方背书关系。

## 导出文件

两端的 PNG 均从同一张方形插画等比缩小，保留透明通道。128 px 版四边各留 4 px，256 px 版各留 8 px。

| 文件 | 用途 | 字节数 |
| --- | --- | ---: |
| `codex/assets/icon-128.png`、`deepseek/assets/icon-128.png` | Codex 输入框图标、DeepSeek 小图 | 各 35,803 |
| `codex/assets/icon-256.png`、`deepseek/assets/icon-256.png` | Codex 插件标识、DeepSeek 清单导出的主图标 | 各 129,290 |
| `deepseek/icon.svg` | 内嵌同一张 256 px PNG 的独立 SVG | 172,628 |

DeepSeek 主图标须在 256 KiB 以内，发布校验脚本会核对清单路径和文件大小。Antigravity 当前清单未声明图标字段。
