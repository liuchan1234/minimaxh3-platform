# MiniMax H3 生成台

把 RunPod 上那套 MiniMax-H3 ComfyUI 工作流包成一个网页：登录、传参考素材、写提示词、点生成、下载 mp4。

- 后端：Node 22 + Express + multer，单进程，无数据库。
- 前端：原生 HTML/CSS/JS，无构建步骤。
- 部署：Railway 单副本 + `/data` 卷；GPU 在 RunPod 上手动开关。

## 它能做什么

| 功能 | 说明 |
|---|---|
| 登录 | 单一共享密码，签名 HttpOnly cookie，7 天有效 |
| GPU 控制 | 启动时现租一台 4090，停止时释放 pod；显示运行时长与估算花费 |
| GPU 监控 | 运行中显示显卡型号、显存占用/剩余、运行时长、估算花费和近 5 分钟显存趋势，每 5 秒刷新 |
| 参考素材 | 图片 ≤ 9、音频 ≤ 3、视频 ≤ 1，拖不上就直接点按上传 |
| 素材库 | 配了 R2 后图片/音频/视频永久保存；生成页用弹窗挑选用哪几张，不会把整个库都塞进任务 |
| 资产管理 | 独立页面 `/assets`：文件夹树、搜索、筛选、分页、预览、改名、批量移动/删除 |
| 设置 | 顶栏「设置」用文件夹树选择成片归档到 R2 的哪个文件夹，可新建文件夹，默认 `results/` 根目录 |
| 参数 | 画幅、分辨率倍率、时长、步数、种子、LoRA 强度、稀疏注意力 tau |
| 任务 | 串行队列，最多排队 5 个；轮询状态，完成后可在页面预览/下载 |
| 多条分镜 | 快速生成页可切换「多条分镜」：每条分镜自己的提示词、时长、种子和参考图，一次提交后按顺序逐镜生成，整批只占一个队列位；提示词、参考图和成片都写入批次目录，重启不丢，可取消 / 重试未完成镜头 / 换种子重试 / 复制回编辑器 |
| 恢复 | pod 不在或原机器没空卡时，删除旧 pod 按 payload 新租一台（后台自动重建每小时最多 2 次，手动启动不受限） |
| 短剧 | 故事原文 → DeepSeek 拆镜 + 资产清单 → 补图 / 选图 → 每镜最终提示词（可手改、可复制）→ 外部生成 → 逐镜回传 mp4 → ffmpeg 拼接成片；另有自动逐镜生成 + 拼接的兼容模式 |
| 小说 | 一句话创意 → 总纲 → 人物表 → 卷纲 → 章纲 → 逐章正文；每个节点都能手改，每次生成都会把前文按聊天顺序重放，写偏了可以只重写一章，最后导出 Markdown |
| 生图工作台 | 独立页面 `/images`：任意提示词 + 最多 3 张参考图（本地上传或从 R2 资产库选），1–4 张批量、种子 / 步数 / CFG / 尺寸可调；历史画廊写盘，可预览、下载、「再来一张」，或存进指定资产库文件夹 |

分辨率倍率在服务端强制不超过 1.0（模板里是 1.5，1.5 会解码 OOM）。时长夹在 2–12 秒（12 秒是 H3 节点的硬上限），步数夹在 4–40。

多条分镜的数据自包含在 `DATA_DIR/shot-batches/<批次 id>/`：成片在 `clips/<镜头 id>.mp4`，参考图在 `refs/<镜头 id>/<n>.<ext>`；索引是 `DATA_DIR/shot-batches.json`。参考图在**提交时**就复制进批次目录，所以本地上传 24 小时清扫、R2 素材被删都不影响已保存的历史记录；删除批次或到期清理会连带删掉整个目录。

## 界面

顶栏固定五块：**快速生成 · 短剧 · 生图 · 小说 · 资产库**，右侧是 GPU 状态胶囊（点开看显存 / 运行时长 / 估算费用，并启停 pod）、设置与退出；窄屏收进「菜单」。登录后进入上次停留的页签。

- **快速生成**：提示词编辑器 + 参考素材 + 折叠的参数面板；「开始生成」在底部粘性操作栏，滚到哪都看得到，`Ctrl / ⌘ + Enter` 也能提交。任务队列显示提示词摘要、阶段进度和取消按钮。顶部可切到「多条分镜」：分镜卡片列表（提示词 / 时长 / 种子 / 每条独立参考图）共用一个画幅与画质面板，一次提交后台顺序逐镜生成；右侧「分镜记录」保存每一批的提示词、参考图和成片，可取消、重试未完成镜头、换种子重试、复制回编辑器或删除。服务重启后批次显示「已中断」，不会自动唤醒 GPU。
- **短剧**：项目列表与项目工作区分离。列表页管资产库、新建项目和历史项目；点开项目进入独立工作区，只显示当前阶段。顶部阶段条可回看已完成阶段（只读），未来的阶段锁定；底部粘性操作栏给出下一步按钮，以及不能点的原因（缺图、缺提示词、还有镜头没回传…）。
- **生图**：独立页面 `/images`，左侧写提示词和参数，右侧显示生图 GPU、当前队列和历史画廊（详见下面的[生图工作台](#生图工作台)）。
- **资产库**：独立页面 `/assets`，顶栏可返回工作台。
- **手机（≤720px）**：导航收进菜单，阶段条横向滚动，操作栏固定在底部，弹窗变底部抽屉；完整流程可用。

## 短剧工作台

默认新建的是**手动工作台**：每一步都要人点确认，平台不会自动开始烧 GPU。

1. 「短剧」页签 → 资产库添加角色 / 场景 / 道具。角色建议上传**一张 2×3 六视图角色板**（头正 / 头侧 / 头背 + 全身正 / 全身侧 / 全身背），场景可按视角分张上传；每个资产最多 6 张图（存 `/data/characters/`，每个资产一个独立文件夹，角色目录名可读（如 `苏念薇-3f2a9c1e/`）；角色按**造型**分别计数，见下面的「角色造型」和「角色文件夹与换装生成」）。**角色**还可以带 1 条参考音频（MP3 / WAV 最稳，5–15 秒单人干声，不要背景音乐和混响）：这是 H3 的**音色参考**，只属于这个角色，重新上传会替换旧文件；情绪、语速、语气仍由分镜的「表演情绪」和台词控制，不需要录多条。参考音频和图片一起存在资产库，做短剧时不用再单独上传。
2. 粘贴故事原文、勾选本集资产、选**本集节奏**、画幅和**画面风格** →「生成分镜」。不再手填总时长：DeepSeek 先按故事信息量和节奏估算本集时长（`estimatedSeconds`），再按这个时长拆镜。节奏分三档——**舒缓**（约 60–100 秒，6–10 镜，留白多）、**标准**（约 35–65 秒，4–8 镜）、**紧凑**（约 20–40 秒，3–6 镜，对白密）；参考区间只用于提示模型，硬上限仍是 `DRAMA_MAX_PROJECT_SECONDS`（默认 120 秒）。故事太长时会返回常驻提示，建议拆成多集。DeepSeek 同步返回镜头表和资产清单，清单会区分角色、场景、道具并标出缺图项。生成后直接进入项目工作区。

   **画面风格**是全片锁定的：选「真人电影感 / 3D 国漫仙侠 / 厚涂国漫 / 日系动画」之一，风格描述会同时写进拆镜提示词、每张资产图提示词和每个镜头提示词，并配一组负向提示词（选真人就压动漫/CG，选 3D 就压真实皮肤）。负向提示词只在 `IMAGE_CFG > 1` 时参与采样（cfg=1 时 ComfyUI 会整条跳过无条件分支），所以默认配置是不挂 Lightning LoRA、30 步 / cfg 3.5，负向词真正生效，代价是单张图比 4 步快速稿慢一个数量级；想换回快速稿就把 `IMAGE_LORA` 设成 Lightning 文件名并配 `IMAGE_STEPS=4` / `IMAGE_CFG=1`，此时负向词会重新变成摆设。「智能」表示让拆镜模型自己决定。风格可以在工作区头部随时改，但**已生成的资产图不会自动重画**，需要重新生图；直接改风格文本等于自定义风格，预设会被清掉。资产卡片里展开「最终生图提示词（含画面风格）」，可以看到实际提交给 Qwen 的完整提示词和对应的负向提示词。场景名统一用「地点-时段」（如「客厅-夜」），全片同名即复用同一张场景图。

   拆镜模型返回的 `style` **只允许写画风 / 媒介 / 质感 / 色调 / 镜头语言**，不会把服装、场景、时代、时段或景别写进去——「青灰官服、木构街署、晨光斜洒」这类内容属于造型或镜头描述，写进 `style` 会被拼到每一张资产图上（现代办公室也会被画成古装）。衣装变化请用角色的[造型](#角色造型同一角色多套服装)，场景和时间请写进镜头自己的画面描述。

   **AI 素材图比例**：新建弹窗的「高级设置」里可以分别给**角色定妆照 / 场景图 / 道具图**选比例，默认 2:3（1056×1584）、3:2（1536×1024）、1:1（1024×1024），每个下拉都带 16:9（1536×864）。自动模式读同一组设置；手动项目在「② 资产」阶段还能改，选完立即保存。比例只影响 AI 生成的**素材参考图**，不改变成片画幅；已生成的图不会被重画，队列里还没开始的任务按执行时的设置生成。
3. **① 分镜**：逐镜改画面描述 / 时长 / 景别 / 机位 / 运镜 / 接上一镜 / 表演情绪 / 台词 / 说话人 / 环境声 / 种子，可增删排序；总时长超上限标红。镜头默认收起，点「展开」编辑，避免一屏堆满输入框。景别、机位、运镜、接法是**受控词表**（下拉选择）；模型返回的同义词会归一（`medium close-up`→中近景、`dolly in`→推近），认不出的原文保留并标「非标准」，不会静默丢失。运镜会写进最终提示词的 `=== SPEC ===`（`Shot:`），情绪写进 `=== CONTENT ===` 的 `Performance tone:` 和 `=== SHOT 1 ===` 的阶段行；接法决定下一镜是末帧开画还是用参考视频承接。生成分镜时模型会先按场景节拍重组剧情，并要求每镜写清起幅/落幅、保持人物轴线和视线方向、对话优先正反打。解析阶段还会检查衔接：换场景却标成「连续」会自动改为「切」，相邻硬切景别和机位完全相同会在项目顶部提示剪辑点可能生硬。
4. **② 资产**：给每个资产补图，或点「从我的资产选择」把 R2 素材库里的图复制进项目资产库；缺图时主按钮禁用并列出缺哪几个，也可「跳过缺失」。上传会自动在资产库建记录并建立映射。角色有多套造型时卡片上会多出造型页签，图片、采用和提示词都按造型分开（见下面的[角色造型](#角色造型同一角色多套服装)）。配了生图 GPU 的话，每项还有「AI 生图 / AI 重生」，一次「AI 补齐缺图」会把清单里缺的部分排进队列（详见[生图 GPU](#生图-gpuqwen-image-资产图片)）。
5. **③ 提示词**：点「生成全部提示词」或单镜「重新生成」。平台按 `<Subject N>` / `<Picture N>` 组装八段式 H3 提示词：`=== SPEC ===`、`=== SUBJECT DEFINITIONS ===`、`=== CONTENT ===`、`=== RETENTION ===`、`=== STYLE ===`、`=== SHOT 1 (0.0–Ns) ===`、`=== SOUND ===`、`=== HARD CONSTRAINTS ===`，编号与本镜参考图来自同一次解析，不会错位。描述全用英文，只有 `<d>[Chinese] …</d>` 里是中文台词，最后一行固定「除了角色台词外，不许有中文」。配置了导演模型（`DEEPSEEK_API_KEY`）时，导演稿负责 summary / look / 主体英文属性 / 2–8 个连续时间阶段和每句台词的时间窗（一镜一次连续生成，不是镜内切镜）；没有导演稿或导演失败时回退模板，结构仍是新的八段，但源文本可能保留中文。提示词最长 8000 字符，超长时先压缩描述，`=== SOUND ===` 和 `=== HARD CONSTRAINTS ===` 不会被截掉。提示词作为记录保存，可直接手改；可在提示词框上方点「插入八段式结构」拿到一份可编辑骨架。改分镜文字或时长会标「可能过期」，但不拦下一步；改资产侧——造型描述、采用的定妆图/场景主图、本镜造型或换绑资产——已保存的自动/导演提示词会立刻就地重建，不用再点一次生成（旧版导演稿会先保留现有提示词，等下次重新生成提示词再换新稿；手改过的提示词和已回传视频的镜头不动，仍显示「可能过期」）。镜头提示词里的服装/场景文字只来自资产卡片里可编辑的「造型描述」，与「最终生图提示词」是两回事：换图或改生图提示词都不会动镜头提示词。发现少图可以点「← 返回补图」退回资产阶段，补完再确认回来。

   **角色参考音频（音色参考）的归属规则**：只有本镜有台词、并且说话人（`speakerId`；为空时取本镜第一个角色）正是该角色的参考资产时，才把这条音频作为 `ref_audio_N` 送进 H3，单镜最多 3 条（`DRAMA_VOICE_REFS=0` 可整体关闭）。提示词用 `<Audio N> is the voice-timbre reference for <Subject M>.` 写明「这条音频属于谁」，台词行写 `At MM:SS.sss–MM:SS.sss, <Subject M> says, <delivery>, using the vocal identity and timbre of <Audio N>: <d>[Chinese] …</d>`，并在 `=== RETENTION ===` 里注明只保留音色、情绪/语速/语气按表演描述调整、不复制原音频里的台词和背景声。**不会把一个角色的声音借给同镜的其他角色**：说话人没有音频、说话人不在本镜参考资产里、或本镜没台词，都不挂音频，提示词也不会出现 `<Audio>`。
6. **④ 生成视频 · 平台批量生成**：确认提示词后，底部主按钮是「一次生成全部镜头」。平台复用自动模式的 H3 链路，逐镜生成还没有视频的镜头，但**不会自动合成**；任务入队时项目直接进入第 4 步的后半段「检查视频」。生成使用你保存/手改过的最终提示词，原样送进 H3，不再自动附加末一镜的末帧或参考视频。失败或取消后主按钮变成「继续生成剩余 N 镜」，只补没完成的镜头，已完成的 GPU 结果保留。也可以完全不用平台：逐条「复制」或导出 `.md`，在外部 AI 工具生成，然后点「视频已经生成好了，去上传」。「外部工具已生成」勾选只是本机核对进度，不写回项目。
7. **④ 检查视频**：每个镜头可以播放预览，来源标为「平台生成」或「已上传」。展开镜头可以看到本镜最终提示词，点「展开全部提示词」可一次看完整集；这里显示的就是实际送进 H3 的版本。平台生成不满意的镜头，展开后点「重新生成视频」：只重做这一镜、默认换一个新的随机种子、覆盖当前视频，其他镜头不动，成片需要重新合成；同场景后面的镜头不会自动重做，衔接可能变化。展开后的镜头还可以直接改本镜时长（2–12 秒）和最终提示词——这两个就是重生成实际读取的输入，改完点「重新生成视频」会先保存再覆盖，不用回到第③步；只改不生成时，旧视频保留，卡片标「视频待更新」。改完时长如果和提示词里的 `Duration: Ns` 对不上，页面会弹窗问要不要按新时长重写这一镜的提示词：确认后直接覆盖提示词、按新时长重排阶段行和时间码，现有视频保留并标「待更新」；取消则先不同步，之后可以点卡片里的「按新时长重新生成提示词」再来一次，或者自己手改。这条路径即使已有视频也能重写提示词（服务端 `allowLocked`），不用先删视频；同一个「镜头时长 + 提示词时长」组合只问一次。也可以把 mp4 拖进对应卡片或点「选择视频」，服务端用 ffprobe 校验：必须有音轨、分辨率不能太小、时长接近镜头脚本（±max(1.5 秒, 35%)）、画幅与项目一致；不通过会显示在对应卡片里。可以整镜替换，也可以删除视频后重新上传；第③步里已有视频的提示词仍会锁定（服务端同样拦：直接调「生成提示词」接口会返回 409），但在检查视频页可以直接改最终提示词，不需要删视频。还有镜头没有视频时「合成成片」禁用并显示数量；全部到齐后如果实际片段合计超过项目总时长上限，操作栏会提示一句（不拦合成）。
8. **⑤ 合成成片**：所有镜头都完成后点「合成成片」。优先 `-c copy` 直接拼接，参数不一致（尺寸、帧率、像素格式、音频采样率 / 声道）时自动逐镜归一化（24fps h264/aac 48kHz 立体声）再拼；成片可在线播放或下载。已合成项目可点「重新编辑视频」回到检查视频阶段，成片记录会清空，镜头视频保留。
9. 自动模式仍保留：新建时选「自动逐镜生成 + 拼接」，确认后可点「开始生成」，整集进单并发队列，完成后 ffmpeg 拼接。同场景的相邻两镜会按分镜里的 `transition` 自动选衔接方式（老分镜没有这个字段时，按景别和机位是否都相同来推断）：**标为 continuous 的连拍**，把上一镜最后一帧裁出来作为本镜的额外参考图（占用一个 `<Picture N>` 槽位，提示词要求本镜第一个画面与它对位）；**标为 cut（或换了景别/机位）**，则把上一镜成片作为 `ref_video_0`，由模型自己重新取景；换场景时都不带，避免旧布景串进新镜。末帧开画的镜头生成后会算一次首帧 SSIM，镜头卡片上显示「首帧对齐 91%」这种实际相符度，低于预期可以只重跑这一镜。`DRAMA_CHAIN_MODE=auto|frame|video|off` 可固定或关闭（`DRAMA_CHAIN_SHOT_REFS=0` 仍等同于 `off`）。六视图角色板也会按本镜景别只裁出需要的那个视图再上传（特写取头部正面、近景取头部四分之三、中景取全身四分之三、全景取全身正面；机位在背面时改取对应的背面视图），提示词同步说明；认不出景别时仍传整张。`DRAMA_CROP_SHEET=0` 可关闭。

进入工作区后只有当前阶段能编辑：点阶段条回看旧阶段时输入框只读，底部只提供「回到当前阶段」；改完内容切换阶段会先自动保存。轮询刷新不会覆盖正在编辑的输入框或已展开的镜头。

依赖：自动拆镜需要 `DEEPSEEK_API_KEY`；视频上传校验、平台逐镜生成和两种模式的合成都需要 `ffmpeg`/`ffprobe`。缺 key 时「生成分镜」禁用（已有项目仍可打开和编辑），网页上暂时不能新建项目；缺 ffmpeg 时上传、平台生成和合成按钮禁用。

**注意**：项目里的资产按种类 + 名字匹配。删除资产库记录后，资产清单会回到「缺图」；六视图角色板只上传一张图，提示词会要求按本镜景别 / 机位选取对应视图。自动模式开始生成时会把资产图片快照进项目，运行中的项目不受后续改名影响。

### 角色造型（同一角色、多套服装）

穿越、伪装、年龄跨度这类故事里，同一个角色会有明显不同的造型——比如苏念薇在现代职场穿西装，到了仙界换成青灰官服。**一个角色可以带多套「造型」**：每套造型有自己的描述、生图提示词、六视图角色板、图片（各自最多 6 张）和「用这张」采用图；**参考音频、名字、说话人身份仍然只有一份**，不随造型复制。

- **资产库**：角色卡按造型分组，第一套永远是「默认造型」（列表里显示为「默认造型」，顶层描述 / 提示词 / 角色板就是它）。表单里「＋ 添加造型」可以再加其他造型，填标签（如「现代职场」「古装官服」）、描述和提示词。标签在同一个角色内不能重复，`默认`/`default` 视为默认造型；默认造型和最后一个造型不能删，已经传了图的造型也不能删（先删图）。
- **分镜**：拆镜模型看到多个造型时会按剧情拆分，并在每镜的 `variants` 里声明这个角色本镜用哪套（如 `{"苏念薇": "古装官服"}`）。镜头编辑器里，勾选中的多造型角色旁边会出现一个造型下拉，默认造型 + 其他造型；改选后只影响这一镜。
- **资产阶段**：多造型角色会显示造型页签，切换查看每套造型的图、任务、采用状态和最终提示词；生图、上传、从素材库选择、AI 补齐都按当前造型进行，互不串图。缺图 / 待确认按「造型」统计，只有**被镜头用到的造型**才阻塞下一步；没被用到的造型可以先空着。批量生成会一次补齐所有被用到的缺图造型。
- **提示词与视频**：参考图按本镜选中的造型取（`<Picture N>` 来自那套造型的图），造型本身由参考图决定，中文造型标签不会再写进英文提示词；同一角色的音频仍只挂一次 `<Audio N>`，不会因为两套造型多出音频槽。
- **给进行中的项目补造型**：资产库给已有角色新增造型后，不用重新拆镜（资产确认后也不允许重拆）——项目在下一次刷新时会自动把新造型同步进资产阶段，未采用、未使用的造型不会卡住任何步骤。补好图后，到「画面提示词」阶段每个角色旁边会出现「本镜造型」下拉，直接指定这一镜用哪套；保存后本镜提示词会立刻按新造型的「造型描述」和采用图重建，不用再点生成。想要导演稿重新设计运镜，再点「重新生成这一镜」。已经生成视频的镜头要先删视频才能改。
- **旧项目**：升级后自动变成「只有默认造型」，不用重新拆镜、也不用重生成提示词；镜头没有 `characterVariants` 时一律按默认造型处理，行为和以前一致。

数据上，素材库角色记录升级到 v2：`variants: [{id, label, description, imagePrompt, sheetLayout, sheetViews}]`（`id` 为 `default` 或 `var-<uuid>`，改标签不改 id），图片带 `variantId`；项目资产清单的每个角色 subject 也带 `variants`，镜头用 `characterVariants: {角色key: 造型id}` 记录本镜造型。迁移只补默认造型和 `variantId`，不删图、不改时间戳、不强制重新拆镜。

### 角色文件夹与换装生成

**每个资产一个可读文件夹。** 素材库里每个角色 / 场景 / 道具现在是一张可折叠的文件夹卡片，头部显示名称、种类、造型/图片/音频数量和磁盘目录名（如 `苏念薇-3f2a9c1e`），展开后才是造型分组、缩略图、上传、【✨ 换装生成】和改资料/删除。生成中的任务会在收起状态下也在文件夹头部显示进度。

磁盘上，角色记录写入 `DATA_DIR/characters/<角色名>-<短id>/`（角色名截断、清洗 Windows 非法字符和保留名）；场景 / 道具没有 `folder`，仍以记录 id 为目录。旧版本留下的角色目录 `characters/<uuid>/` 会在启动时按记录的 `folder` **幂等迁移**过去：目标不存在就 rename，新旧目录同时存在就把文件合并进新目录，单个资产失败只记日志、不影响启动，也不修改 `updatedAt`。改名角色时会尝试把目录一起 rename；目标已存在或文件被占用（Windows）则保留旧目录，记录里的 `folder`（场景/道具为 id）始终是唯一路径来源。**外部备份 / 同步工具请按记录的 `folder` 字段或可读目录名走，不要写死角色的 `<id>/`。**

**换装生成。** 展开角色文件夹 →「✨ 换装生成」：

- 内置分类：仙子、古风、现代都市、民国、校园、职场、武侠、赛博朋克、礼服、奇幻；也可以「＋ 新建分类」添加自己的分类（名称 + 关键词提示，最多 50 个，可删除）。自定义分类只影响之后的新任务。
- 点「随机创作提示词」会用 `DEEPSEEK_API_KEY` 让模型结合角色名 / 描述 / 已有造型和分类关键词写一套新的服装、发型、妆容、配饰，回填可编辑的「造型标签 / 造型描述 / 生成提示词」；每次结果都不同，可以反复重掷。没有配 LLM 时按钮禁用，但仍可手写提示词生成。
- 参考图默认取默认造型里最新的六视图角色板，其次默认造型最新图，也可以从该角色现有图片里另选一张。角色还没有图片时不能生成，先上传定妆图。
- 生成走 **Qwen-Image-Edit 2509**（同一张脸、只换装），默认输出 **1056×1584 的 2×3 六视图角色板**；面板里的「输出尺寸」可以换成 16:9 等其它比例（非 2:3 时六视图排版可能被裁切）。和项目资产生图共用同一个 GPU 串行门，不会同时跑两张图。生图空闲检查也把换装任务算作忙碌，不会中途停 pod。
- 结果先落在 `characters/.tmp/` **只做预览**：满意后点「保存到角色文件夹」，才会创建/复用造型并把图片写进该角色的可读目录；「重新生成」或「丢弃」不会留下记录。预览默认保留 24 小时，重启后清空。
- 保存时造型标签不能为空或「默认」，否则回退到分类名——换装图永远不会写进默认造型；每个造型最多 `CHARACTER_IMAGES_MAX`（默认 6）张图，保存前就会检查，超限提示换标签或删旧图。任务状态为 `queued / running / done / failed / cancelled / saved`，失败信息显示在面板里。

对应接口见下面的 [接口](#接口)。`GET /api/config` 的 `drama` 下多一个 `lookStudio.enabled`（参考图生图工作流是否可用），分类列表由素材库页按需请求 `/api/look-categories`。

## 小说工作台

独立页面 `/novel`，数据单独存在 `/data/novels.json`，和短剧互不影响。

1. **新建**：填一句话创意，按需改题材、受众、文风、主角、爽点、感情线、总字数 / 卷数 / 每卷章数 / 每段章纲章数 / 每章字数、视角、禁忌。默认 80 万字、8 卷、每卷 50 章、每 20 章一段章纲；界面上会实时算出「按当前设置一共多少章、多少万字」。
2. **故事总纲**：参考热门同类小说的设定和爽点，产出主线起承转合、分卷卷纲、反派升级节奏和爽点节奏表。
3. **人物设定**：按出场顺序输出主要人物表（外貌锚点、说话方式、核心欲望、秘密、各卷状态变化、写崩禁忌）。
4. **卷纲**：每卷单独一份，章节使用全书全局编号。新建项目只创建第 1 卷；写完当前卷后点侧栏「下一卷」，创建并切换到下一卷，再手动生成它的卷纲。生成第 N 卷卷纲时只重放第 N-1 卷的卷纲和最后一段章纲，作为交接。
5. **章纲**：按 **20 章一段**生成（1–20、21–40、41–50……），每段只重放本卷卷纲和该段之前最近 2 段。表格会被解析出来，自动预填该段每章的标题和细纲；原始 Markdown 仍是唯一事实来源，手改表格后点保存会重新同步。已生成段用 chip 切换，也可以只重新生成某一段；本段生成后才会出现「生成下一段」。
6. **正文**：逐章生成 3000 字左右，按细纲写、起承转合、结尾留悬念。每章都能手改并自动保存（约 1.5 秒），也可以定稿。章节列表只显示当前卷，章号仍是全书全局编号；本章所属段还没生成章纲时，要么先生成该段，要么手写本章细纲。点「生成本章」前如果前面有章没写，会提醒；重新生成会覆盖当前正文并二次确认。

**上下文怎么带过去**：生成不是把一堆字段塞进一条提示词，而是按聊天窗口的顺序重放。总纲和人物表始终在最前；卷纲只重放目标卷；章纲只重放目标段和本卷前两段；写正文时只带**本章所属卷的卷纲 + 本章所属段的章纲**，更早的卷不会重复塞入。然后是前情：最近 **10 章**已写正文完整带上，更早的已写章节各用一条自动生成的前情摘要（150–250 字）代替，避免几十万字后撑爆上下文、输入成本平方增长。摘要缺失时先退回本章细纲，不会阻断生成；修改章节正文会让该章摘要失效，下次生成时自动重补。老项目在下次生成章节时自动补齐摘要，单次最多补 24 章，剩余的下次继续。中间断章的章节会跳过并在界面提醒。每章右侧的「本章上下文」可以直接看到这次实际发送的完整消息和估算 token，卷纲 / 章纲消息会标出卷号和段范围，摘要消息会标成「前情摘要」。导出仍然包含全部正文。

**提示词**：每个节点都有一份默认模板，变量是 `{{genre}}`、`{{chapter}}` 这类占位符；项目里点「提示词」可以改当前项目的版本，改完只影响这个项目，点「恢复默认」再保存即可还原。模板和变量列表由 `GET /api/novels/:id/prompts` 返回。

**模型与限制**：默认 `deepseek-v4-pro`（1M 上下文），正文走纯文本模式、不走 JSON mode；总纲类温度 0.8，正文 1.1。生成使用 SSE 流式读取，避免长请求在等待首字节时被网关按空闲断开；单次最长等 300 秒，前端会显示已等待秒数。`deepseek-v4-pro` 默认会先思考，思考 token 和正文共用 `max_tokens`，所以设定类默认给 16384、正文 24576，并把 `reasoning_effort` 降到 `low`；如果只想最快出稿，可以把它设成 `none`。前情摘要走独立的短请求：非流式、`reasoning_effort=none`、温度 0.3、默认 800 输出 token，最多 3 个并发，同样受生成路由的超时与保活保护。没配 `DEEPSEEK_API_KEY` 时仍然可以建项目、手写设定和正文，只是生成按钮禁用。所有生成受 200 次/小时的独立限流保护；这是防死循环的兜底，按正常写作速度（每章几分钟）远达不到。修改设置只影响最后一卷和后续卷，已建卷的范围与已写章节不会被重排或删除。

**导出**：工作区右上角「导出 .md」按卷输出卷纲和每段章纲（`## 第N卷卷纲`、`## 第N卷 第a–b章章纲`），正文按全书章号排序拼成一个 Markdown 文件下载。

V1.5 的范围是「多卷、每卷独立卷纲、每 20 章一段章纲、手动创建下一卷、一次写一章」。批量续写、跨卷全文一致性检查、自动收敛伏笔仍不在范围内。

## 生图工作台

独立页面 `/images`，和短剧资产图、换装生成共用同一台生图 GPU 与同一个串行门（`ImageGate`），三边交替使用不会并发抢显卡。

1. **提示词**：任意文本，≤4000 字；负向提示词 ≤1000 字，放在「高级设置」里。负向词只有在 `IMAGE_CFG > 1` 时才参与采样，默认 30 步 / cfg 3.5 就是为此保留的；切到 Lightning 快速稿（`IMAGE_STEPS=4` / `IMAGE_CFG=1`）后负向词不生效。
2. **参考图**：最多 3 张。可以本地上传（走 `/api/uploads`，24 小时后被清扫），也可以从 R2 资产库挑（服务端用 `assets.buffer` 读回，不需要浏览器直连桶）。有参考图时走 Qwen-Image-Edit 工作流；没配置 `IMAGE_EDIT_WORKFLOW_PATH` 时参考图区禁用，只能文生图。参考图在任务开始时复制到 `/data/gallery/.tmp/<batchId>/`，所以排队久了也不会因为上传过期而失败，同一批只准备一次。
3. **参数**：尺寸预设 1:1 / 4:3 / 3:4 / 16:9 / 9:16 / 3:2 / 2:3（也可手填 256–2048，服务端取整到 16 的倍数）、步数 1–80、CFG 0–20、种子（留空随机）。一次提交 1–4 张，同一个提示词、连续种子（给了基础种子就是 `base..base+N-1`，否则每张独立随机），逐张排队生成，每张单独过 GPU 门。
4. **队列**：按批次显示进度，排队中可取消、生成中可停止。服务端队列上限 `IMAGE_MAX_QUEUE`（默认 40 张），超过返回 429。
5. **历史画廊**：完成的图落在 `/data/gallery/<jobId>.png`，索引在 `/data/gallery.json`，重启不丢。可预览大图、下载、删除、把参数填回表单「再来一张」。重启时所有未完成任务一律标「已中断」，**不会自动唤醒 GPU**，需要手动重新提交。
6. **存入资产库**：配置了 R2 时，画廊卡片可以选文件夹（默认「生图」，也可临时新建）和文件名写入素材库；重复保存是幂等的。删除本地任务不会删 R2 副本。
7. **节省**：画廊只保留最近 `IMAGE_GALLERY_MAX` 张（默认 300）或 `IMAGE_GALLERY_TTL_DAYS` 天（默认 30），每小时随 `sweep()` 清理；生图 GPU 仍按 `IMAGE_IDLE_STOP_MINUTES` 空闲自动停机，新队列计入「忙碌」，排队期间不会被误停。

## 本地跑（不需要 GPU）

```bash
cd platform
npm install

# 终端 1：假 ComfyUI（接受上传、返回 mp4；装了 ffmpeg 时返回真实 h264/aac 片段）
npm run mock

# 终端 2：假 DeepSeek（短剧返回两镜分镜；小说返回确定性的总纲 / 人物 / 卷纲 / 章纲 / 正文）
npm run mock-llm

# 终端 3：平台，外部模式
APP_PASSWORD=test1234 SESSION_SECRET=devsecret \
COMFY_URL=http://127.0.0.1:8188 DATA_DIR=./.tmp-data PORT=3100 \
DEEPSEEK_API_KEY=dummy DEEPSEEK_BASE_URL=http://127.0.0.1:8199 \
npm start

# 终端 4：单镜 + 短剧端到端冒烟
BASE_URL=http://127.0.0.1:3100 PASSWORD=test1234 node scripts/smoke.mjs
BASE_URL=http://127.0.0.1:3100 PASSWORD=test1234 node scripts/drama-smoke.mjs
```

打开 <http://127.0.0.1:3100>，输入 `test1234`。单镜冒烟走完登录 → 上传 → 提交 → 等完成 → 下载；如果配置了生图（`IMAGE_COMFY_URL` 或 RunPod，且生图工作流可读），还会提交一张 512×512、1 步的图，校验 PNG 头后删除，配置了编辑工作流时再跑一张参考图任务。分镜批次冒烟提交 2 镜（第一镜带 1 张暂存参考图），校验逐镜成片、暂存参考图、记录列表和删除后 404，再提交一批「取消 → 换种子重试」，确认重试的批次能完整跑完（旧队列槽位不会覆盖重试结果）。短剧冒烟先走手动工作台：建资产 → 上传 → 拆镜 → 确认分镜 → 生成提示词 → 手改提示词 → 确认到生成视频 → 验证手动模式拒绝自动开始；有 ffmpeg 时会先验证「一次生成全部镜头」不自动合成、单镜重新生成只改目标镜头且换种子、清理生成结果，然后生成小型测试 mp4，继续验证逐镜上传（错误画幅 / 时长被拒、替换、删除）、合成成片是否可播放、重新编辑，以及自动模式的逐镜生成与拼接。

本地跑视频上传校验、平台生成与合成需要 `ffmpeg` 和 `ffprobe` 在 PATH 里（或设置 `FFMPEG_BIN`/`FFPROBE_BIN`）。没有 ffmpeg 时短剧冒烟会跳过平台批量生成、单镜重做、视频上传与合成部分，手动工作台和编辑接口仍会检查。

单测：

```bash
npm test
```

覆盖图构建（0/1/9 张图、0/3 音频、1 视频、参数覆盖、越界夹取、悬空引用/占位/槽位不连续检测）、cookie 签名、限流、原子写，以及生图工作台的批量种子、参数夹取、参考图 staging / 路径校验、取消与删除、画廊持久化 / 重启中断 / 定期清理。

## 部署到 Railway

前置：GitHub 私有仓库里有本项目；Railway 账号已登录。

1. **新建项目**：<https://railway.com/new> → *Deploy from GitHub repo* → 选 `minimaxh3-platform`。
   如果列表里看不到私有仓库，点 *Configure GitHub App* 把该仓库授权给 Railway。
2. **配构建**：Railway 会自动读到根目录的 `Dockerfile` 和 `railway.json`，不用改。
3. **加变量**（*Variables* → *Raw Editor* 一次粘贴）：

   ```
   RUNPOD_API_KEY=你的 RunPod API key
   APP_PASSWORD=给同事用的访问密码
   SESSION_SECRET=用下面命令生成的随机串
   POD_ID=现有的 pod id
   DATA_DIR=/data
   PUBLIC_ORIGIN=https://占位，生成域名后回来改
   MAX_UPLOAD_MB=100
   POD_WAKE_TIMEOUT_MS=1200000
   POD_HOURLY_USD=0.89
   DEEPSEEK_API_KEY=你的 DeepSeek key
   ```

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

   `POD_ID` 是 RunPod 控制台里那个 8 位左右的 pod id（也记在本机 `h3-pod-pack/pod-id.txt`）。留空也能跑：第一次生成时会按 `workflows/h3-gpu-pod.json` 新建一个。平台租到新 pod 后会把 id 写进 `/data/pod.json`，之后以它为准，不用改这个变量。`workflows/` 里的请求体还是 v1 写法（`imageName` / `gpuTypeIds` / `dockerStartCmd`），客户端发送前会自动转成 v2（`api.runpod.io/v2`，2026-11-15 起 v1 已停用），老文件不用改。

4. **挂卷**：服务 *Settings → Volumes → Add Volume*，挂载路径填 `/data`。
   没挂卷也能启动，但重启后任务记录和成片会丢（`DATA_DIR` 会回退到容器临时目录）。
5. **生成域名**：*Settings → Networking → Generate Domain*，拿到 `https://xxx.up.railway.app`。
6. **回填**：把第 3 步的 `PUBLIC_ORIGIN` 改成这个域名（带 `https://`），Railway 会自动重新部署。
7. **验证**：打开域名 → 输密码 → 顶部状态应显示「GPU 已停止 / 不计费」→ 点「启动 GPU」。
   首次冷启动 4–5 分钟，状态变「GPU 运行中」后提一条 2 秒任务试水。

区域建议 Singapore（Railway *Settings → Region*）。控制在网页上实时看，真机生成在 RunPod 上跑，区域只影响页面响应速度。

部署后切到「短剧」页签，新建卡片上不应出现「未配置 DeepSeek / ffmpeg 不可用」提示；先建一个角色、跑一条 2 镜小样，确认每镜都有声音、成片能连续播放，再跑完整单集。

### 只想连一台已经在跑的 GPU

不想让平台管 pod 的话，把 `POD_ID` 去掉，改成：

```
COMFY_URL=https://<pod-id>-8188.proxy.runpod.net
```

外部模式下「启动/停止 GPU」按钮会隐藏，pod 得自己在 RunPod 控制台或 `h3-pod-pack` 里开关。

## 生图 GPU（Qwen-Image 资产图片）

第二个 GPU pod 只负责画资产图：角色六视图板、场景图、道具图。和视频 pod 分开的好处是——画一张图是十几秒，生成一镜是六七分钟，混在一台卡上只会互相排队；而且两边可以单独开关，画完图就能把生图 pod 停掉。

配置后，**② 资产** 阶段每一项多出「AI 生图 / AI 重生」，阶段标题右侧多出「AI 补齐 N 项缺图」和生图 GPU 的启停按钮。生成结果直接写进资产库并绑定到清单项，浏览器刷新、服务重启都不会丢。自动模式下如果还有缺图，开始生成时会先把缺的图画完再开拍（画不出来就报错停下，不会带着空参考图硬生成）。

### 模型文件

两个 pod 共用同一个网络卷，ComfyUI 也只装一份，所以模型只需要下载一次。默认工作流用的是 **Qwen-Image-2512**（Apache-2.0，可商用）：

| 放到 | 文件 |
|---|---|
| `models/diffusion_models/` | `qwen_image_2512_fp8_e4m3fn.safetensors` |
| `models/text_encoders/` | `qwen_2.5_vl_7b_fp8_scaled.safetensors` |
| `models/vae/` | `qwen_image_vae.safetensors` |
| `models/loras/` | `Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors`（快速稿可选；默认不用它） |
| `models/diffusion_models/` | `qwen_image_edit_2509_fp8_e4m3fn.safetensors`（参考图生图，可选） |
| `models/loras/` | `Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors`（参考图生图快速稿可选） |

RunPod 的 pod 没有 exec 接口，所以下载本身就是一个小 CPU pod 的启动脚本：它把文件写进 `/runpod-volume/models/…`，把进度写进 `ui-comfy-image/dl.log`，再把那个目录用 HTTP 暴露出来让人在外面读。本地脚本负责租 pod、跟日志、下完把 pod 删掉：

```bash
node scripts/download-qwen-models.mjs          # 先建 pod，再等下载，完成即删除
node scripts/download-qwen-models.mjs --keep   # 留着 pod 自己看日志
node scripts/download-qwen-models.mjs --pod <id>  # 接已经存在的下载 pod
```

只做文生图时合计约 31 GB，加上参考图生图的两个文件约 52 GB；EU-RO-1 上一般 10–40 分钟，CPU pod 费用几美分。这个账号上的 pod 会被别的自动化删掉，所以脚本会重新建 pod 接着下——半截文件留在 `ui-comfy-image/dl-cache/`，`hf_hub_download` 断点续传，不会从头再来。

对应请求体是 `workflows/qwen-image-download-pod.json`，可读版启动脚本是 `workflows/qwen-image-models.sh`（改了脚本要重新生成 JSON 的 `dockerStartCmd[2]`）。已经有 shell 的机器上也可以手动 `hf download`，把文件按上表放进 `$V/models/` 对应目录即可。

生图 pod 启动时会逐个打印 `MODEL OK <大小> <路径>`，缺文件则打印 `MODEL MISSING`，不会等到生图时才看到一个 ComfyUI 的 “value not in list”。

fp8 的 20B 主模型约 20 GB。2026-10-29 在 4090（23.5 GiB 可用）上实测：1056×1584 六视图板 124 s（含首次从卷里把 20 GB 权重读进显存），之后 1536×1024 场景 19.5 s、1024×1024 道具 16.2 s，显存占用 21.1 / 23.5 GiB，还剩约 2.4 GiB 余量——**不要再往上加分辨率**，`asset-images.js` 的 2048 上限是给别的模型留的。上面的秒数是挂 Lightning（4 步 / cfg 1）的快速稿。默认配置走非蒸馏模型 30 步 / cfg 3.5，采样计算量大约是快速稿的 15 倍，单张要几分钟——这是让负向提示词生效必须付的成本。文件名字不一致时不用改代码，用 `IMAGE_UNET` / `IMAGE_CLIP` / `IMAGE_VAE` / `IMAGE_LORA` 覆盖。

> **许可**：Qwen-Image / Qwen-Image-2512 是 Apache-2.0。更新的 Qwen-Image 2.1（7B、原生透明、10 图编辑，ComfyUI 0.37 起原生支持）质量更好、更快，但用 **Qwen Research License（仅限非商业）**。要做收费产品就留在 2512，或者另外拿商业授权再换。

### 开一台生图 pod

`workflows/qwen-image-gpu-pod.json` 是创建 pod 用的请求体：4090、EU-RO-1、同一个网络卷，启动命令会把输出目录放到 `/runpod-volume/ui-comfy-image/`，避免和视频 pod 的 `output/` 抢文件名。可读版启动脚本是 `workflows/qwen-image-boot.sh`（JSON 里的 `dockerStartCmd[2]` 就是它）。

启动脚本额外做两件事：

- 先用 **8189** 端口把 `boot.log` 暴露出来。8188 要等 ComfyUI 监听才通，没有这个端口时整个启动过程是黑的；2026-10-29 实测就是靠它才看到 10 分钟里时间花在哪。
- 检查全部模型文件（含参考图生图的两个），逐条打印 `MODEL OK <大小> <路径>` 或 `MODEL MISSING`，不用等到生图时才看到 ComfyUI 的 “value not in list”。

冷启动实测 **~11 分钟**（两次：639 s、657 s），时间几乎全在 ComfyUI 导入核心节点上——代码和 venv 都在网络卷上，几千个 `.py` 从网络文件系统读进来就是这个速度，关掉自定义节点也没变快。所以 `IMAGE_POD_WAKE_TIMEOUT_MS` 默认给了 20 分钟，**画一批图时别中途停 pod**；第一张图还要额外等 20 GB 权重读进显存（124 s），之后每张才 16–20 s。

```bash
# 让它自己租（没有 IMAGE_POD_ID 时，第一次生图会自动创建）
IMAGE_POD_ID=
# 或者指定一台已有 pod
IMAGE_POD_ID=<pod-id>
```

只想接一台已经跑着的 ComfyUI，就用 `IMAGE_COMFY_URL=https://<pod-id>-8188.proxy.runpod.net`，此时页面上的生图 GPU 启停按钮不起作用。

生图 GPU 会自己省钱：队列空满、且连续 `IMAGE_IDLE_STOP_MINUTES`（默认 15 分钟）没有任何生图任务时，服务端直接删 pod 释放 GPU，状态写回 `image-pod.json`（`autoStoppedAt`）。有排队或正在跑的任务时绝不提前停；想手动控制就把它设成 `0`。注意停机后下一次生图要重新经历那 ~11 分钟冷启动。

启停入口在右上角的 **GPU 状态浮层**里（视频 GPU 下面一块「生图 GPU」），短剧的资产阶段只保留「AI 补齐缺图」按钮。第一次生图本来就会自动租 pod，浮层里的启动只是提前热身。

### 参考图生图：同一张脸换造型

同一角色有两套造型（现代职场装、仙界官服）时，纯文生图会把两张脸画成两个人。开启参考图生图后，非默认造型会以同一角色已有的一张定妆图为依据，用 **Qwen-Image-Edit 2509** 只换服装、发型和妆容，脸保持同一个人：

- **默认造型**永远走文生图——它本身就是全片的身份锚点，从自己生成自己没有意义。
- **非默认造型**默认「自动」：借用默认造型**已采用**的那张定妆图；默认造型还没采用图时退到最新一张。没有可用图就按文生图生成。
- 资产卡上每个造型多一个「参考图（保持同一张脸）」下拉：自动 / 不使用参考图（文生图）/ 指定该角色的任意一张图。指定图在状态里是显式 id，自动是空串，关闭是 `none`。
- 自动模式在编辑工作流不可用时**静默回退文生图**并在任务里留一条 warning；手动指定的图不会被悄悄降级，会直接报错「参考图生图未配置」。
- 自定义提示词会替换默认的造型描述，但项目画面风格不会丢：提示词会先加一段「只把参考图当身份依据、保持同一张脸、按文字换装」的指令，再把 `整体风格：…` 放在最前面、接上自定义描述，避免编辑图退回参考图自己的写实画风。负向提示词照常来自画面风格；默认 cfg 3.5 时会参与采样，只有切回 Lightning 快速稿（cfg 1）时才失效。

实现上参考图走 `TextEncodeQwenImageEditPlus` 的 `image1`（ComfyUI 会把参考图缩放到约 1024×1024 后把 latent 打包进 conditioning），空 latent 只负责输出尺寸，所以六视图板的尺寸和文生图完全一致，提示词里的 `<Picture N>`、裁切逻辑都不受影响。工作流在 `workflows/qwen-image-edit-2509-api.json`。

- `IMAGE_EDIT_WORKFLOW_PATH` 指向编辑工作流；**留空或删掉文件即关闭**，资产卡不显示参考图下拉，行为回到纯文生图。
- `IMAGE_EDIT_UNET` / `IMAGE_EDIT_LORA` / `IMAGE_EDIT_LORA_STRENGTH` 可覆盖模型文件名和强度；`IMAGE_EDIT_LORA` 默认留空，编辑用的 Lightning 节点会被移除。编辑图默认跟随 `IMAGE_STEPS` / `IMAGE_CFG`（30 步 / cfg 3.5），也可用 `IMAGE_EDIT_STEPS` / `IMAGE_EDIT_CFG` 单独覆盖；设置 `IMAGE_EDIT_LORA` 时编辑默认自动变成 4 步 / cfg 1。cfg > 1 时负向提示词才生效。
- 编辑模型是另一个 20 GB 的 UNet，和文生图模型不会同时常驻；第一次生成编辑图会重新从卷里读权重，`IMAGE_MAX_RUNTIME_MS` 默认 10 分钟对 1056×1584 够用。显存吃紧时把造型尺寸调小，或关掉参考图生图。

对应接口是 `PATCH /api/drama/projects/:id/asset-plan` 的 `referenceImageId`（配合 `subjectKey` 和 `variantId`）：

```json
{ "subjectKey": "character:苏念薇", "variantId": "古装官服", "referenceImageId": "" }
```

`""` = 自动借用默认造型、`"none"` = 关闭参考图、其他值 = 把该角色的某张图固定为参考。参考图必须属于该角色，否则返回 400。

### 换成别的工作流

`workflows/qwen-image-2512-api.json` 是普通的 ComfyUI API 格式导出（`/prompt` 收到的那个 JSON）。平台只按 `class_type` 找节点：`UNETLoader`、`LoraLoaderModelOnly`（可选）、`ModelSamplingAuraFlow`、`CLIPLoader`、`VAELoader`、两个 `CLIPTextEncode`（正 / 负）、`EmptySD3LatentImage`、`KSampler`、`VAEDecode`、`SaveImage`。把新工作流导出成 API 格式后，用 `IMAGE_WORKFLOW_PATH` 指过去即可；缺节点会在提交前就报错，不会把半张图算进项目。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `RUNPOD_API_KEY` | 托管模式必填 | — | 只存在服务端，不发给浏览器 |
| `RUNPOD_API_BASE` | 否 | `https://api.runpod.io/v2` | RunPod 控制接口地址。v1 的 `rest.runpod.io` 已于 2026-11-15 停用；RunPod 再换域名时改这里即可，不用改代码 |
| `APP_PASSWORD` | 是 | — | 网页登录密码；不设则永远登录不上 |
| `SESSION_SECRET` | 强烈建议 | 随机临时值 | 换掉会让所有人重新登录 |
| `POD_ID` | 否 | — | 现有 pod；为空时首次生成自动创建 |
| `COMFY_URL` | 否 | — | 设置后进入外部模式，禁用 pod 生命周期管理 |
| `DATA_DIR` | 否 | `./data` | Railway 上填 `/data` |
| `PUBLIC_ORIGIN` | 建议 | 同请求 Host | 写操作 Origin 白名单；生成域名后填上 |
| `PORT` | 否 | `3000` | Railway 会自动注入 |
| `MAX_UPLOAD_MB` | 否 | `100` | 单文件上限 |
| `MAX_TOTAL_UPLOAD_MB` | 否 | `150` | 单条任务素材合计上限 |
| `MAX_QUEUE` | 否 | `5` | 排队上限 |
| `JOB_MAX_RUNTIME_MS` | 否 | `1200000` | 单条任务生成超时（20 分钟） |
| `SHOT_BATCH_MAX_SHOTS` | 否 | `12` | 一个分镜批次最多几条分镜 |
| `SHOT_BATCH_MAX_TOTAL_REFS` | 否 | `60` | 整批参考图张数上限 |
| `SHOT_BATCH_MAX_REF_MB` | 否 | `300` | 整批参考图字节上限（提交时全部复制到批次目录） |
| `SHOT_BATCH_MAX_PROMPT_CHARS` | 否 | `8000` | 单条分镜提示词长度上限 |
| `SHOT_BATCH_SHOT_MAX_RUNTIME_MS` | 否 | `1200000` | 单镜生成超时（20 分钟） |
| `SHOT_BATCH_MAX_RUNTIME_MS` | 否 | `14400000` | 整批生成超时（4 小时），超时后剩余镜头标记失败 |
| `SHOT_BATCH_MAX_CONSECUTIVE_FAILURES` | 否 | `3` | 连续失败多少镜后提前停止，避免 pod 异常时空烧 GPU |
| `SHOT_BATCH_MAX_BATCHES` | 否 | `30` | 保留多少个终态批次（进行中的永远保留） |
| `SHOT_BATCH_TTL_DAYS` | 否 | `30` | 终态批次保留天数，过期随每小时清扫删除 |
| `POD_WAKE_TIMEOUT_MS` | 否 | `1200000` | 等 GPU 就绪的超时 |
| `COMFY_POLL_MS` | 否 | `3000` | 轮询 `/history` 的间隔 |
| `POD_HOURLY_USD` | 否 | `0.89` | 只用于页面估算，不影响计费 |
| `IMAGE_POD_ID` | 否 | — | 生图 pod；为空时首次生图自动租一台 |
| `IMAGE_COMFY_URL` | 否 | — | 外部生图 ComfyUI；设置后禁用生图 pod 管理 |
| `IMAGE_POD_PAYLOAD_PATH` | 否 | `./workflows/qwen-image-gpu-pod.json` | 创建生图 pod 的请求体 |
| `IMAGE_WORKFLOW_PATH` | 否 | `./workflows/qwen-image-2512-api.json` | 生图 API 工作流 |
| `IMAGE_UNET` / `IMAGE_CLIP` / `IMAGE_VAE` / `IMAGE_LORA` | 否 | 工作流里的值 / 空 | 模型文件名覆盖；`IMAGE_LORA` 默认留空 = 不用 Lightning（负向词才生效） |
| `IMAGE_STEPS` / `IMAGE_CFG` | 否 | `30` / `3.5` | 采样步数与 CFG；cfg 必须 > 1 负向提示词才参与采样。切 Lightning 快速稿时设 `4` / `1` |
| `IMAGE_EDIT_WORKFLOW_PATH` | 否 | `./workflows/qwen-image-edit-2509-api.json` | 参考图生图 API 工作流；留空 = 关闭参考图生图 |
| `IMAGE_EDIT_UNET` / `IMAGE_EDIT_LORA` | 否 | 工作流里的值 / 空 | 编辑模型文件名覆盖；`IMAGE_EDIT_LORA` 默认留空 = 不用编辑用 Lightning |
| `IMAGE_EDIT_LORA_STRENGTH` | 否 | `1` | 编辑用 Lightning LoRA 强度 |
| `IMAGE_EDIT_STEPS` / `IMAGE_EDIT_CFG` | 否 | 跟随 `IMAGE_STEPS` / `IMAGE_CFG` | 编辑图独立的步数与 CFG；设置 `IMAGE_EDIT_LORA` 时默认 `4` / `1` |
| `IMAGE_POD_HOURLY_USD` | 否 | `0.89` | 生图 pod 费用估算 |
| `IMAGE_POD_WAKE_TIMEOUT_MS` | 否 | `1200000` | 等生图 GPU 就绪超时（冷启动实测约 11 分钟） |
| `IMAGE_MAX_RUNTIME_MS` | 否 | `600000` | 单张图生成超时 |
| `IMAGE_IDLE_STOP_MINUTES` | 否 | `15` | 生图 GPU 空闲多少分钟后自动停机（`0` = 不停） |
| `IMAGE_MAX_QUEUE` | 否 | `40` | 生图工作台最多排队多少张（含正在生成的一张），超出返回 429 |
| `IMAGE_GALLERY_MAX` | 否 | `300` | 生图画廊最多保留多少张终态图片（最少 20） |
| `IMAGE_GALLERY_TTL_DAYS` | 否 | `30` | 生图画廊保留天数，过期随每小时清扫删除 |
| `R2_ACCOUNT_ID` | 否 | — | Cloudflare 账户 ID（R2 概览页右侧） |
| `R2_ACCESS_KEY_ID` | 否 | — | R2 API Token 的 Access Key ID |
| `R2_SECRET_ACCESS_KEY` | 否 | — | R2 API Token 的 Secret（只存服务端） |
| `R2_BUCKET` | 否 | — | 存储桶名称 |
| `R2_ENDPOINT` | 否 | 自动 | 欧盟/自定义 endpoint，一般不用填 |
| `R2_PREFIX` | 否 | 空 | 共用别的桶时的 key 前缀，例如 `xh_test`；空 = 直接写桶根 |
| `DEEPSEEK_API_KEY` | 短剧拆镜必填 | — | 只存服务端；没有它「生成分镜」和「随机换装提示词」返回 503 |
| `DEEPSEEK_BASE_URL` | 否 | `https://api.deepseek.com` | 兼容网关或本地 mock |
| `DEEPSEEK_MODEL` | 否 | `deepseek-chat` | 需要支持 JSON mode |
| `DEEPSEEK_MAX_TOKENS` | 否 | `8192` | 分镜 JSON 的输出上限；8–10 镜的详细分镜可能超过 4096 |
| `DEEPSEEK_TIMEOUT_MS` | 否 | `90000` | 单次补全超时 |
| `DEEPSEEK_NOVEL_MODEL` | 否 | `deepseek-v4-pro` | 小说生成模型；正文走纯文本模式 |
| `DEEPSEEK_NOVEL_TEMPERATURE` | 否 | `1.1` | 小说正文温度 |
| `DEEPSEEK_NOVEL_OUTLINE_TEMPERATURE` | 否 | `0.8` | 总纲 / 人物 / 卷纲 / 章纲温度 |
| `DEEPSEEK_NOVEL_MAX_TOKENS` | 否 | `16384` | 设定类节点输出上限（含思考 token） |
| `DEEPSEEK_NOVEL_CHAPTER_MAX_TOKENS` | 否 | `24576` | 单章正文输出上限（含思考 token） |
| `DEEPSEEK_NOVEL_REASONING_EFFORT` | 否 | `low` | `none` / `low` / `high` / `max`；默认 `high` 会占满小预算 |
| `DEEPSEEK_NOVEL_TIMEOUT_MS` | 否 | `300000` | 单次小说生成超时（最长 5 分钟） |
| `DEEPSEEK_NOVEL_RECENT_CHAPTERS` | 否 | `10` | 写新章时保留全文的最近章节数；更早章节改用摘要 |
| `DEEPSEEK_NOVEL_SUMMARY_MAX_TOKENS` | 否 | `800` | 单章前情摘要输出上限（非流式、`reasoning_effort=none`） |
| `DRAMA_MAX_SHOTS` | 否 | `10` | 单集镜头上限 |
| `DRAMA_MAX_PROJECT_SECONDS` | 否 | `120` | 单集成片总时长硬上限（10 镜 × 12 秒）；节奏只做参考 |
| `DRAMA_MAX_CHARACTERS` | 否 | `12` | 单个项目可选资产上限（角色 / 场景 / 道具），只影响项目选角 |
| `ASSET_LIBRARY_MAX` | 否 | `200` | 全站共享资产库总容量（角色 + 场景 + 道具） |
| `DRAMA_SHOT_MAX_RUNTIME_MS` | 否 | `1200000` | 单镜生成超时 |
| `DRAMA_PROJECT_MAX_RUNTIME_MS` | 否 | `10800000` | 整集生成超时 |
| `DRAMA_FFMPEG_TIMEOUT_MS` | 否 | `600000` | 一次拼接/归一化超时 |
| `DRAMA_FFMPEG_CONCAT_MODE` | 否 | `auto` | `auto` / `copy` / `reencode` |
| `FFMPEG_BIN` | 否 | `ffmpeg` | 二进制路径 |
| `FFPROBE_BIN` | 否 | `ffprobe` | 二进制路径 |
| `CHARACTER_IMAGES_MAX` | 否 | `6` | 每个资产最多图片；角色按**每个造型**分别计算；六视图角色板算一张 |
| `CHARACTER_IMAGES_PER_SHOT` | 否 | `2` | 每镜每角色最多参考图 |
| `CHARACTER_AUDIOS_MAX` | 否 | `1` | 每个角色参考音频条数；重新上传会替换最旧的一条，设 `0` 关闭上传 |
| `CHARACTER_AUDIO_MAX_MB` | 否 | `20` | 单条参考音频大小上限（同时受 `MAX_UPLOAD_MB` 夹取） |
| `DRAMA_VOICE_REFS` | 否 | `1` | 设 `0` 时短剧完全不把角色参考音频送进 H3 |
| `DRAMA_MAX_SHOT_SECONDS` | 否 | `12` | 单镜时长上限；12 秒是 H3 节点硬上限，这个值只能往下调（例如 `8`） |
| `DRAMA_CHAIN_MODE` | 否 | `auto` | 同场景相邻镜的衔接方式：`auto`（分镜标 `continuous` 用上一镜末帧，标 `cut` 用 `ref_video_0`）、`frame`、`video`、`off` |
| `DRAMA_CHAIN_SHOT_REFS` | 否 | `1` | 旧开关，设 `0` 等同于 `DRAMA_CHAIN_MODE=off` |
| `DRAMA_CROP_SHEET` | 否 | `1` | 自动生成时按景别把六视图角色板裁成单视图；设 `0` 传整张 |
| `MAX_STORY_CHARS` | 否 | `12000` | 故事原文长度上限 |

四个 R2 变量缺任何一个都会退回本地卷存储，素材库面板自动隐藏。

## 素材存储（Cloudflare R2）

不配也能用：上传走 Railway 中转，存在 `/data` 卷里。配了之后浏览器拿到服务器签发的临时地址，**直接把文件 PUT 进桶里**，Railway 只记一条元数据；成片也会在 R2 存一份，页面里的「预览 / 下载」是 302 跳到签名 URL，不占 Railway 流量。

### 一次性配置

1. **建桶**：Cloudflare 控制台 → R2 → *Create bucket*，名字例如 `minimaxh3-assets`。保持私有（不要开 Public access）。
2. **建 API Token**：R2 → *Manage R2 API Tokens* → *Create API token* → 权限选 **Object Read & Write**，范围限定到上面那个桶。创建后会显示一次 `Access Key ID` 和 `Secret Access Key`，连同页面上的 `Account ID` 一起填进 Railway。
   - 注意 Access Key ID 是 **32 位**那串，别和页面顶部显示的 token 名称混了。
3. **配 CORS**（浏览器直传必须）：进桶 → *Settings* → *CORS Policy* → 粘贴：

   ```json
   [
     {
       "AllowedOrigins": ["https://你的-railway-域名.up.railway.app"],
       "AllowedMethods": ["GET", "HEAD", "PUT"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   本地调试再加一条 `"http://127.0.0.1:3100"`。`AllowedOrigins` 必须写完整 origin（协议 + 域名，不带结尾斜杠），写 `*` 也能用但不推荐。
4. **填变量**：`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET` 四个都填上，Railway 自动重新部署；页面刷新后「素材库」面板出现。

### 复用已有的桶（不新建）

已经有一个 R2 桶（例如 animebox 的 `animebox-media-test`）时不用再建，只要满足：

1. 这个桶的 S3 凭据（`S3_ACCESS_KEY` / `S3_SECRET_KEY`）是 **Object Read & Write** 权限，且范围包含该桶。
2. 给本平台一个 key 前缀：`R2_PREFIX=xh_test`。所有对象变成 `xh_test/assets/...` 和 `xh_test/results/...`，和别人的数据互不干扰；删库项只会删前缀内的对象。
3. **CORS 仍然要加本平台的 origin**。桶的 CORS 是整桶的，改的时候把新 origin **追加**到已有列表里，别覆盖掉原项目的配置。拿不到桶级权限（读 CORS 报 403）就找桶的所有者加。

没加成 CORS 也能用：浏览器直传失败后自动改走 `POST /api/assets/upload`，由服务器把同一份文件写进 R2，素材库和成片归档行为一致，只是多占一次 Railway 上行流量。

### 行为

- 上传两步：`POST /api/assets/presign` 拿签名 PUT 地址 → 浏览器直传 → `POST /api/assets/commit` 由服务端 `HEAD` 校验大小、读文件头校验真实类型，不合格的会被删掉。
- 直传失败（多半是 CORS 没配）会**自动退回**服务端中转：`POST /api/assets/upload` 直接写 R2；没配 R2 时才落到卷里。
- 素材库的项目记在 `/data/assets.json`（只有元数据）；删库项会同时删掉 R2 对象。
- **文件夹**：R2 没有真目录，文件夹就是 key 前缀。素材落在 `assets/<kind>/<文件夹>/<id><ext>`，成片落在 `results/<文件夹>/<jobId>.mp4`（默认目录可在顶栏「设置」里改，见下），桶里看到的结构和页面一致。新建空文件夹会写一个零字节的 `<文件夹>/` 占位对象（S3 控制台靠它显示目录）；删文件夹要求里面没有素材、也没有子文件夹。移动/重命名文件夹时服务端先复制对象，元数据写成功后才删旧对象，复制失败不会丢原文件。
- **短剧产物自动归档**：本地 `/data` 只是工作副本，R2 才是长期存档。资产图生成或上传后进 `assets/image/角色库/<characters|scenes|props>/`，角色参考音频进 `assets/audio/角色库/characters/`，逐镜成片进 `assets/video/<剧名-项目短 id>/镜头/`，合成成片进 `results/<剧名-项目短 id>/final.mp4`，成片下载/播放优先走 R2 签名链接。key 由源记录（图片 id / 镜头 id / 项目 id）决定，重跑只会覆盖，不会堆重复文件；归档失败只打日志，不影响生图和合成。逐镜成片放在 `assets/video` 下的目的是可以直接当后续镜头的**参考视频**挑走。
- 如果桶的 CORS 没配好，浏览器控制台会报 `blocked by CORS policy`，按上面第 3 步补上即可。

### 从素材库挑选参考素材

「参考素材」里的「📚 从素材库选择」打开选择弹窗（只在配了 R2 时出现）：

- 图片 / 音频 / 视频分页签，按文件夹筛选，点卡片勾选或取消，右上角打勾
- 弹窗只负责挑选，底部「使用所选」才把结果写回本次任务；打开时会预勾选当前已选的素材
- 数量上限按「本地上传 + 素材库勾选」合计：图片 9、音频 3、视频 1，超了会当场提示
- 直接用「＋ 参考图/音频/视频」上传的文件仍然会立即加入本次任务（它们本身就是参考素材），想不用就点缩略图上的 ×
- 文件夹的新建/改名/移动/删除在「资产库」页面做

### 设置成片保存目录

顶栏「设置」打开设置弹窗（配了 R2 才出现），可以指定生成结果归档到 R2 的哪个文件夹：

- 弹窗里有一棵可展开/收起的**文件夹树**（素材库已有的文件夹 + `results/` 根目录），点名字即选中，选中行高亮，输入框和路径预览同步更新
- 「＋ 新建文件夹」在当前选中的文件夹下创建子文件夹（支持 `A/B` 多级），建完自动选中
- 也可以直接在输入框里填路径。填 `成片/十月`，之后的成片就落在 `results/成片/十月/<jobId>.mp4`；留空 = `results/` 根目录
- 支持 1–4 级路径，文件夹不存在会自动创建；非法路径（`..`、超过 4 级）会被拒绝
- 保存后立即生效，但只影响**之后完成**的任务；已经存好的成片不会自己挪动（要挪去「资产库」里批量移动）
- 设置存在 `/data/settings.json`，重启/重新部署后保留

### 资产管理页面

顶栏「资产库」进入 `/assets`，是一个独立的素材管理界面：

- 左侧文件夹树（含「未分类」），点文件夹筛选，支持新建/重命名/删除空文件夹
- 顶部按类型筛选、按文件名搜索；每页 60 个，可继续加载
- 上传直接进入当前文件夹；图片/音频/视频自动识别
- 单张卡片支持预览、改名（只改显示名，桶里的 key 不动）、移动、删除
- 勾选多张后可批量移动或删除
- 下载走 `/api/assets/:id/download`，由服务端签一个带 `attachment` 的地址后 302

### GPU 资源面板

顶栏右侧的 GPU 状态胶囊显示 pod 当前状态（运行中 / 启动中 / 已停止 / 未配置）。点开浮层后：

- **启停按钮**：pod 停着也能从这里启动；运行中或启动中可停止，旁边显示已运行小时数与估算费用。
- **显卡型号**：取 ComfyUI `/system_stats` 里的 `devices[0].name`，去掉 `cuda:0` 前缀和后缀的分配器名。pod 不在线时指标区隐藏，只保留启动入口。
- **显存占用 / 剩余 / 进度条**：`vram_total - vram_free` 算占用；超过 90% 进度条转黄红色，方便判断是不是快到 OOM 了。
- **运行时长与估算花费**：来自平台自己的 `pod.json`（启动时记的时间）× `POD_HOURLY_USD`，不是 RunPod 的账单。
- **显存趋势**：保留最近 60 个采样点，约 5 分钟，纯前端绘制；数据每 5 秒从 `/api/pod/stats` 拉一次。

ComfyUI 的 `/system_stats` 只给显存，不提供 GPU 利用率、温度和功耗，所以面板没有这几项。要看这些得在 pod 上另起一个 `nvidia-smi` 小服务，超出当前范围。

pod 停着的时候前端不发 `/api/pod/stats`（`/api/pod` 的状态不是 `running/starting` 就跳过），服务端也会先用 RunPod 接口确认 `desiredStatus === RUNNING`，避免每次查询都卡在代理超时上。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` | `{password}` → 种 cookie；5 次/15 分钟限流 |
| POST | `/api/logout` | 清 cookie |
| GET | `/api/health` | 健康检查，不探 pod |
| GET | `/api/me` | 当前是否已登录 |
| GET | `/api/pod` | 模式、状态、运行时长、估算费用 |
| GET | `/api/pod/stats` | 显卡型号、显存总量/占用/剩余、ComfyUI 版本（读 pod 的 `/system_stats`） |
| POST | `/api/pod/start` | 启动或重建 pod |
| POST | `/api/pod/stop` | 删除 pod、释放 GPU（网络卷里的模型保留） |
| GET | `/api/options` | 画幅/采样器/调度器选项（优先从 pod 的 `/object_info` 拉） |
| GET | `/api/prompt-template` | 模板里的示例提示词 |
| GET | `/api/config` | `{r2, resultFolder, maxUploadMb, limits, drama, image}`，前端据此决定走直传还是中转、短剧/生图按钮是否可用 |
| GET | `/api/settings` | `{r2, resultFolder}`：成片归档目录 |
| POST | `/api/settings` | `{resultFolder}` → 保存归档目录（留空 = `results/` 根目录；1–4 级路径） |
| POST | `/api/assets/presign` | `{name, kind, size, folder?}` → `{assetId, key, folder, uploadUrl, headers}` |
| POST | `/api/assets/commit` | `{assetId, kind, ext, name, folder?}` → 素材元数据 + 1 小时签名地址 |
| POST | `/api/assets/upload` | multipart `kind` + `folder?` + `file` → 服务端直接写 R2（直传失败时的退路） |
| GET | `/api/assets` | 支持 `kind` / `folder` / `q` / `offset` / `limit`；返回 `{assets, total, folders, root, totals}` |
| GET | `/api/assets/:id/download` | 302 到带下载文件名的签名地址 |
| PATCH | `/api/assets/:id` | `{folder}` 移动（`""` = 根目录），或 `{name}` 改显示名 |
| DELETE | `/api/assets/:id` | 删除素材（含 R2 对象） |
| POST | `/api/assets/folders` | `{path}` → 新建文件夹（可多级，`人物/主角`） |
| PATCH | `/api/assets/folders` | `{from, to}` → 重命名文件夹（连同子文件夹和素材一起移动） |
| DELETE | `/api/assets/folders?path=` | 删除空文件夹 |
| POST | `/api/uploads` | multipart `kind` + `file` → `{uploadId}`（R2 未配置或直传失败时） |
| GET | `/api/uploads/:file` | 图片预览（需登录） |
| POST | `/api/jobs` | `{prompt, params, assets:{images[],audios[],video}}` → `{jobId}`；也接受旧的 `images/audios/video` |
| GET | `/api/jobs` | 最近 50 条 + 队列深度 |
| GET | `/api/jobs/:id` | 单条状态 |
| POST | `/api/jobs/:id/cancel` | 取消排队中或生成中的任务 |
| DELETE | `/api/jobs/:id` | 删除已完成 / 失败 / 已取消的任务记录及本机成片（R2 素材库副本保留）；运行中返回 409 |
| GET | `/api/jobs/:id/stream` | 成片（浏览器内播放） |
| GET | `/api/jobs/:id/result` | 成片（附件下载） |
| GET | `/api/shot-batches?limit=30` | 分镜批次摘要列表（新→旧）：`{enabled, active, total, batches}`；摘要不含提示词全文 |
| POST | `/api/shot-batches` | `{title?, params, shots:[{prompt, duration, seed, images[]}]}` → 202 `{batch}`；整批占一个队列位，队列满 429 |
| GET | `/api/shot-batches/:id` | 批次详情：完整提示词、参考图地址、逐镜状态与成片地址 |
| GET | `/api/shot-batches/:id/shots/:sid/file` | 分镜成片；`?download=1` 为附件 |
| GET | `/api/shot-batches/:id/shots/:sid/refs/:rid` | 提交时暂存的参考图（批次删除前一直可读） |
| POST | `/api/shot-batches/:id/cancel` | 取消批次，已完成镜头保留 |
| POST | `/api/shot-batches/:id/retry` | `{shotIds?, reseed?}` → 202；只重置可重试镜头，参考图缺失 409 |
| DELETE | `/api/shot-batches/:id` | 删除批次记录、参考图与成片；运行中 409 |
| GET | `/api/look-categories` | 换装分类：内置 10 个 + 自定义（自定义项带 `custom: true`） |
| POST | `/api/look-categories` | `{label, hint?}` → 201 `{category}`；与内置/自定义同名 409，自定义最多 50 个 |
| DELETE | `/api/look-categories/:id` | 删除自定义分类；内置分类返回 400 |
| GET | `/api/characters` | 资产库列表（角色 / 场景 / 道具） |
| POST | `/api/characters` | `{name, description, voice, kind, sheetLayout, sheetViews, imagePrompt, variants?}`；`variants` 仅角色，全量造型数组，重复标签 409 |
| PATCH | `/api/characters/:id` | 改资料 / 种类 / 角色板形式；带 `variants` 时全量替换造型（默认 / 唯一 / 有图的造型不能删） |
| DELETE | `/api/characters/:id` | 被项目引用时返回 409 |
| POST | `/api/characters/:id/images` | multipart `files`（每造型最多 6 张）或 `{uploadId}` / `{assetId}`，可带 `view` / `variantId`（缺省默认造型） |
| DELETE | `/api/characters/:id/images/:imageId` | 删图与文件 |
| GET | `/api/characters/:id/images/:file` | 资产图预览（需登录） |
| POST | `/api/characters/:id/audios` | multipart `files`（MP3/WAV/FLAC/M4A/OGG/AAC，仅角色；重新上传替换旧音频）或 `{uploadId}` / `{assetId}` |
| DELETE | `/api/characters/:id/audios/:audioId` | 删参考音频与文件 |
| GET | `/api/characters/:id/audios/:file` | 参考音频试听（需登录，按扩展名设 `Content-Type`） |
| GET | `/api/characters/:id/look-jobs` | `{enabled, jobs}`：该角色的换装任务（内存态，含 `status` / `previewUrl` / 保存结果） |
| POST | `/api/characters/:id/look-prompt` | `{categoryId, extra?}` → LLM 生成的 `{variantLabel, description, prompt}`；未配置 LLM 503，每 IP 20 次/小时 |
| POST | `/api/characters/:id/look-jobs` | `{categoryId, prompt, variantLabel?, description?, referenceImageId?, width?, height?}` → 202 `{job}`；参考图缺省自动选角色板，编辑工作流未配置 503；`width`/`height` 要成对给（256–2048，对齐 16 的倍数），缺省 1056×1584 |
| GET | `/api/characters/:id/look-jobs/:jobId/preview` | 预览 PNG（`Cache-Control: no-store`），只对 `done` 任务有效 |
| POST | `/api/characters/:id/look-jobs/:jobId/save` | 保存到角色造型 → `{job, character}`；空/默认标签回退分类名，每造型满 6 张 409 |
| DELETE | `/api/characters/:id/look-jobs/:jobId` | 取消或丢弃任务并删预览；已保存任务 409 |
| GET | `/api/drama/projects` | 项目摘要列表（含 `mode` / `stage` / `pacing` / `estimatedSeconds`）；摘要不含镜头数组，镜头数看 `progress.total` |
| POST | `/api/drama/projects` | `{story, characterIds, params?, mode?, pacing?, storyboard?, imageSizes?}`；`pacing` 为 `舒缓` / `标准` / `紧凑`（默认标准）。`imageSizes` 按素材类型给 AI 素材图尺寸：`{character?, scene?, prop?: {width, height}}`，缺省 `null` 表示用内置默认（角色 1056×1584、场景 1536×1024、道具 1024×1024）。`targetSeconds` 仅为旧版兼容硬上限，不再作为提示词目标 |
| GET | `/api/drama/projects/:id` | 完整项目、镜头（含 `characterVariants`）、资产清单（角色含 `variants`）、提示词记录、进度 |
| PATCH | `/api/drama/projects/:id` | 改标题/参数/镜头/最终提示词（仅 draft/paused/failed/canceled）；`imageSizes` 按类型合并（只传一个类型不影响另外两个），单个类型传 `null` 恢复该类型默认，整块 `null` 全部恢复默认 |
| PATCH | `/api/drama/projects/:id/asset-plan` | `{subjectKey, libraryId, variantId?}` 映射资产库记录；`{subjectKey, approvedImageId, variantId?}` 采用定妆图 / 场景主图；`{subjectKey, description, variantId?}` 修改写进镜头提示词的造型/场景描述（命名造型同步到素材库，其余只改本项目）；`{subjectKey, promptOverride, variantId?}` 保存该资产（或该造型）的自定义生图提示词（空串恢复自动）；`{subjectKey, variantId?, referenceImageId}` 设置造型参考图（空串 = 自动、`none` = 关闭、图片 id = 固定）；`variantId` 缺省为默认造型。改描述、采用图或换绑后，已生成的自动/导演提示词会就地重建（手改过的和已回传视频的镜头不动） |
| POST | `/api/drama/projects/:id/prompts` | `{shotId?, force?, allowLocked?}` 按 `<Subject N>` / `<Picture N>` 生成并保存每镜八段式最终提示词（≤8000 字符；导演稿按新模板重写，旧版导演稿自动失效）；已有视频的镜头锁定（单镜请求返回 409，批量请求跳过）。单镜请求带 `allowLocked: true` 可绕过锁定（检查视频页改时长后重写提示词用）：提示词被覆盖，现有视频保留并标 `videoStale`；批量请求忽略该参数 |
| GET | `/api/drama/projects/:id/asset-images` | `{enabled, tasks}`：本项目的生图队列（内存态） |
| POST | `/api/drama/projects/:id/asset-images` | `{subjectKeys?, force?}` 排队生成资产图；`subjectKeys` 支持 `character:名字::造型标签`（普通 key = 默认造型）；不给 `subjectKeys` 就是补齐缺图，返回 202。尺寸在任务真正执行时读项目的 `imageSizes`（按角色 / 场景 / 道具），没有设置就用内置默认 |
| POST | `/api/image/tasks/:id/cancel` | 取消排队中 / 生成中的单张图 |
| GET | `/api/image/pod` | 生图 GPU 状态、运行时长、估算费用 |
| POST | `/api/image/pod/start` · `/stop` | 启动 / 释放生图 pod（外部模式返回 400）；有生图任务时停止返回 409，带 `{force:true}` 强制 |
| GET | `/api/images/jobs` | 生图工作台任务列表，支持 `limit`（≤200）与 `status`（逗号分隔）；返回 `{enabled, editEnabled, active, total, jobs}`，新→旧 |
| POST | `/api/images/jobs` | `{prompt, negative?, width?, height?, steps?, cfg?, seed?, count? (1–4), references?}` → 202 `{batchId, jobs}`；未配置 503，队列满 429 |
| GET | `/api/images/jobs/:id/file` | 生图 PNG（immutable 缓存）；`?download=1` 为附件；缺失 404 |
| POST | `/api/images/jobs/:id/cancel` | 取消排队 / 停止生成中的任务 → `{job}`；终态 409 |
| DELETE | `/api/images/jobs/:id` | 删除任务和本地图片；生成中 409，R2 副本保留 |
| POST | `/api/images/jobs/:id/save` | `{folder?, name?}` 存入 R2 资产库 → `{job, asset}`；无 R2 400，重复保存幂等 |
| POST | `/api/drama/projects/:id/confirm` | `{stage, force?}` 手动推进阶段（`assets` / `prompts` / `external` / `videos`）；合成阶段由组装接口自动进入 |
| POST | `/api/drama/projects/:id/reanalyze` | 用已存原文重新拆镜（仅 draft 且还在分镜阶段） |
| POST | `/api/drama/projects/:id/generate` | 精细审核项目一次生成全部未完成镜头；返回 202，入队即进入 `videos` 阶段，不自动合成 |
| POST | `/api/drama/projects/:id/shots/:sid/regenerate` | 精细审核项目只重做这一镜，body 可选 `{seed}`；默认换随机种子，返回 202 |
| POST | `/api/drama/projects/:id/start` | 自动模式校验并入队；手动项目返回 400 |
| POST | `/api/drama/projects/:id/resume` | 自动模式从下一个未完成镜头续跑；手动项目返回 400 |
| POST | `/api/drama/projects/:id/cancel` | 取消任务，保留已完成镜头 |
| POST | `/api/drama/projects/:id/reopen` | 已合成项目回到 `videos` 阶段重新编辑视频（清空成片记录，保留镜头） |
| POST | `/api/drama/projects/:id/shots/:sid/video` | multipart `video` 上传单镜 mp4；ffprobe 校验后落盘并把镜头标记完成 |
| DELETE | `/api/drama/projects/:id/shots/:sid/video` | 删除这一镜的视频，镜头回到未完成 |
| POST | `/api/drama/projects/:id/assemble` | 镜头都完成时合成成片；自动模式首次生成也会走到这里 |
| DELETE | `/api/drama/projects/:id` | 删除项目、镜头和成片 |
| GET | `/api/drama/projects/:id/shots/:sid/stream` | 单镜播放 |
| GET | `/api/drama/projects/:id/shots/:sid/download` | 单镜下载 |
| GET | `/api/drama/projects/:id/final/stream` | 成片播放 |
| GET | `/api/drama/projects/:id/final/download` | 成片下载 |
| GET | `/api/novels` | 小说摘要列表 + `{model, llmEnabled, ...}` 配置 |
| POST | `/api/novels` | 新建小说，settings 字段见 `normalizeNovelSettings` |
| GET | `/api/novels/:id` | 完整项目：settings、`volumes` / `currentVolume` / `currentSegmentFrom`、派生 artifact、章节、进度、stale 标记 |
| PATCH | `/api/novels/:id` | 改书名 / settings / `currentVolume` / `currentSegmentFrom`；改每卷章数只调整最后一卷，不删有数据的章节 |
| DELETE | `/api/novels/:id` | 删除项目 |
| POST | `/api/novels/:id/volumes` | 创建下一卷并切换；当前卷还没有卷纲、或达到 `settings.volumes` 时返回 409 |
| PATCH | `/api/novels/:id/artifacts/:key` | `{raw, volume?, from?}` 手改 `outline` / `characters` / `volume` / `chapterPlan`；卷纲按 `volume` 定位，章纲按 `volume + from` 定位并只同步该段章节 |
| GET | `/api/novels/:id/prompts` | 默认模板、项目覆盖、变量列表 |
| PATCH | `/api/novels/:id/prompts` | `{node, template}`；template 为空 = 删除覆盖 |
| PATCH | `/api/novels/:id/chapters/:index` | `{title?, plan?, content?, status?}`，章号为全书全局编号，`status` 支持 `draft` / `final` |
| GET | `/api/novels/:id/context?node=chapter&chapter=N&volume=V&from=F` | 本次实际会发送的完整消息链、字符数和估算 token；卷纲 / 章纲消息带 `volume/from/to` |
| POST | `/api/novels/:id/generate` | `{node, chapter?, volume?, from?}`；`node` 为 `outline` / `characters` / `volume` / `chapterPlan` / `chapter`，同步返回生成结果 |
| GET | `/api/novels/:id/export` | 下载按卷拼好的 Markdown |

任务阶段：`queued → waking → uploading → submitting → generating → downloading → done`，异常时 `failed`，取消是 `canceled`。短剧项目另有一套状态：`draft → queued → running → assembling → done`，另有 `paused/failed/canceled`；重启后运行中的项目转 `paused`，不会自动烧 GPU。手动工作台的项目保持 `draft`，由 `stage` 推进：`storyboard → assets → prompts → external → videos`；点「合成成片」时项目短暂进入 `assembling`，成功后 `done`，失败则为 `failed` 并保留已回传的镜头。外部生成阶段仍可返回修改提示词；已回传视频的镜头提示词锁定，删除该镜视频后可改（检查视频页改时长后，可用「按新时长重新生成提示词」显式重写）。合成成片存在 `/data/drama/final/<项目 id>.mp4`，回传镜头存在 `/data/drama/clips/<项目 id>/<镜头 id>.mp4`。

**重启续跑**：进程重启时，已经开始执行的单镜头任务不再直接作废，而是带着 `resume` 标记重新入队。续跑时只连已经在运行的 pod，绝不会为了续跑去新租 GPU：

- 任务已提交过 ComfyUI（有 `comfyPromptId`）：直接重新轮询那个 prompt，完成就取回成片、归档 R2、标 `done`。
- 没有 prompt id（崩在提交前后）：按输出前缀 `H3_<任务id前8位>_` 去 ComfyUI 的队列和历史里找；找到就接管，找不到就重新上传、重新提交。
- pod 已停止，或 ComfyUI 的队列/历史里都找不到这个任务（pod 被重建过）：标 `interrupted` 并说明原因，不会无限等。

开机时还会**补查**最近 24 小时内被中断、但留有 `comfyPromptId` 的单镜头任务：ComfyUI 里还能找到就直接取回成片改成「完成」。每个任务只补查一次（记 `recoverAttempted`），不会每次重启都重试。

## 代码结构

```
src/server.js        启动、路由、上传、鉴权中间件
src/auth.js          共享密码、HMAC cookie、Origin 校验、限流
src/lib/workflow.js  按任务重建 API 图（核心）+ 不变量校验
src/lib/jobs.js      单并发队列、状态机、持久化、恢复
src/lib/media-refs.js 素材 id 解析（R2 资产优先，其次本地上传），单条与批次共用
src/lib/shot-batches.js 分镜批次记录：校验、参考图暂存、持久化、取消/重试/删除/清理
src/lib/shot-batch-runner.js 批次执行器：唤醒一次 GPU，逐镜上传参考图、生成、落片
src/lib/comfy.js     ComfyUI HTTP 客户端（上传/提交/历史/取片）
src/lib/r2.js        R2 客户端（签名 URL、HEAD、GET/PUT/COPY/DELETE）
src/lib/assets.js    素材库元数据 + 文件夹/移动 + 提交后校验 + 成片归档
src/lib/media.js     扩展名/文件头白名单（上传和素材库共用）
src/lib/runpod.js    RunPod REST（查询/启停/重建/每小时 2 次上限）
src/lib/store.js     原子 JSON 写、目录初始化
src/lib/characters.js  角色库 + 可读文件夹/旧目录迁移 + 定妆图 / 参考音频（文件头校验）
src/lib/character-variants.js 角色造型的纯函数：标签归一、id、qualified key、镜头 map 校验
src/lib/drama.js       短剧项目状态机、持久化、重启对账、校验、估算
src/lib/drama-runner.js 逐镜生成、取消、失败重试、ffmpeg 合成
src/lib/drama-schema.js 分镜 JSON 解析、夹取、镜头编辑校验（纯函数）
src/lib/drama-refs.js  参考图分配、<Picture N> 编号与提示词组装入口（纯函数）
src/lib/h3-template.js 八段式 H3 提示词模板：模型归一、时间窗、渲染与超长压缩（纯函数）
src/lib/novel.js       小说项目持久化、多卷/分段、五阶段生成、上下文预览、Markdown 导出
src/lib/novel-model.js 小说卷/段的纯函数（范围、分段、章号对齐），避免循环依赖
src/lib/novel-prompts.js 小说模板与变量、章纲表格解析、聊天式消息链重放（纯函数）
src/lib/llm.js         DeepSeek 客户端（分镜走 JSON mode，小说正文走纯文本）
src/lib/ffmpeg.js      ffprobe 探测、concat-copy、归一化重编（spawn、无 shell）
src/lib/image-workflow.js  按 class_type 改写 Qwen 生图 API 图（纯函数）
src/lib/image-gen.js   生图 pod 的 Comfy 客户端：唤醒、提交、轮询、取图
src/lib/image-gate.js  单 GPU 串行门（项目资产图与换装生成共用一个 ComfyUI）
src/lib/image-sizes.js 生图尺寸：256–2048 夹取/对齐 16、素材与换装尺寸校验
src/lib/asset-images.js 资产图队列 + 提示词模板（六视图 / 场景 / 道具）
src/lib/look-categories.js 换装分类：内置 10 类 + 自定义分类持久化
src/lib/look-studio.js 换装生成：LLM 提示词、参考图编辑任务、预览/保存/丢弃
src/lib/image-studio.js 生图工作台：批量种子、任务队列、参考图 staging、画廊持久化/清理
public/              单页前端（lib.js 共用工具，upload.js 上传/Fallback，
                     shot-batch.js + shot-batch-ui.js + shot-batch.css 多条分镜，drama.js 短剧页签，
                     variant-ui.js 造型分组/镜头下拉纯函数，
                     look-studio-ui.js 角色文件夹/换装面板纯函数，
                     novel.html / novel.js / novel.css 小说工作台，
                     image-sizes.js 比例预设/素材尺寸下拉纯函数，
                     images.html / images.js / images-ui.js / images.css 生图工作台）
workflows/           api-base.json（已验证的 26 节点 API 图）、三个 pod 创建 payload、
                     qwen-image-2512-api.json（文生图 API 图）、
                     qwen-image-edit-2509-api.json（参考图生图 API 图）、
                     qwen-image-{boot,models}.sh（两个 pod 启动脚本的可读版）
scripts/             mock-comfy.js、mock-llm.js、smoke.mjs、drama-smoke.mjs、
                     download-qwen-models.mjs（把生图模型下到网络卷）
test/                node:test 单测
```

工作流的约束都在 [src/lib/workflow.js](src/lib/workflow.js)：媒体槽位 `ref_images.ref_image_N` 必须从 0 连续；API 格式没有 bypass，所以占位节点会被校验拦下；最终图提交前会自查所有连线。

## 安全说明

- `RUNPOD_API_KEY`、`APP_PASSWORD`、`SESSION_SECRET` 只在服务端环境变量里，任何时候都不会出现在响应或日志里。
- 写操作校验 `Origin`；登录限流；上传扩展名 + 文件头双重校验，服务端重命名，禁止路径穿越。
- **残余风险**：RunPod 的 `<pod-id>-8188.proxy.runpod.net` 本身没有鉴权，知道 pod id 的人可以绕过本平台直接用 ComfyUI。别把这个地址外传；停止 GPU 时它自然不可用。
- 共享密码意味着无法区分是谁提交的任务，也没有单人配额。

## 常见问题

**「等待 GPU 启动超时」** — 去 RunPod 看 pod 日志，通常是镜像启动脚本或模型软链挂了。平台不会无脑重试，20 分钟后标失败。

**启动报 `There are not enough free GPUs on the host machine`** — 已停止的 pod 绑定在原物理机上，那张 4090 被别的租户占走了，RunPod 对恢复不做排队。平台的做法是删掉旧 pod、按 payload 在 EU-RO-1 重新租一台（网络卷会跟着挂到新机器，模型和 ComfyUI 环境都在卷里）。如果整个数据中心都没有空闲 4090，接口会返回一句中文提示，此时再点一次启动即可，失败不产生 GPU 费用。

**停止 GPU 后 RunPod 控制台里找不到 pod** — 这是预期行为：停止等于释放（`DELETE /pods/:id`），避免 pod 一直卡在没空卡的机器上。下次启动会重新租一台，网络卷和里面的模型不受影响。RunPod 上只保留 `uy5uwz3txs` 这个网络卷。

**「megapixels 超过 1.0」** — 不会出现：前端滑杆最高 1.0，服务端再夹一次。若真报这条，说明有人直接调了接口。

**任务失败写着 `pod_lost` 或 `RunPod ... 404`** — pod 被删了。下一次提交会自动重建（每小时最多 2 次，超过要人工到控制台确认）。

**成片下载 404** — 结果文件只保留 7 天，上传素材保留 24 小时。

**重启后任务变「已中断」** — 只有续跑不了的情况才会这样：pod 已经停了，或者 ComfyUI 的队列和历史里都找不到这个 prompt（pod 被重建过）。如果只是平台部署导致的重启，任务会自动续跑并照常出片，不用重新提交。想手动找回 ComfyUI 里已经生成的文件，用 pod 的 `/view?filename=...&type=output` 下载。

**短剧页签「生成分镜」是灰的** — 没配 `DEEPSEEK_API_KEY`，或服务端启动日志提示 DeepSeek 未启用。配好变量重新部署即可。

**项目点开始提示「服务器未安装 ffmpeg」** — 镜像不是最新版本。`Dockerfile` 已经 `apt-get install ffmpeg`，重新部署后 `/api/config` 的 `drama.ffmpeg` 应为 `true`。没有 ffmpeg 时回传视频和合成成片都不可用。

**回传 mp4 被拒绝** — 按提示检查：视频必须带音轨、分辨率至少 64×64、时长与分镜相差不超过 ±max(1.5 秒, 35%)、宽高比与项目画幅一致（例如 9:16 的 720×1280）。平台只接受 `.mp4`，大小受 `MAX_UPLOAD_MB` 限制。同一个镜头重新上传会替换旧文件。

**合成失败但镜头都在** — 点「重新合成」，会先尝试 `-c copy`，不行再逐镜归一化重编；镜头文件不会被删除。手动项目的镜头都在时，可先「重新编辑视频」替换掉损坏的一镜，再点「合成成片」。
