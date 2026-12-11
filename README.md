# 地方志多媒体引文校勘台

面向使用合成资料的社区书稿编校。接收逐版签发的条目、文字段落和素材引文，提供排版可用、备用素材可用和待核查等结果。所有输入为本地文件。

## 输入

- 来件清单的 sources 记录唯一 id 和清单目录内相对路径 file。
- 来件使用 UTF-8。条目标签 article 有 id、revision、received 和 publisher。后续版的 previous 填前版从开标签到闭标签的原始字节 SHA-256。结构错误退回对应文件，其它清单文件仍可受理。
- 段落标签 passage 有 id 和 lang，只含文本，支持 amp、lt、gt、quot、apos 五种预定义实体。
- 自闭合 cite 声明 passage、半开文字坐标 from 和 to、首选 media、可选 alternate，以及半开媒体时间 start 和 stop。文字坐标按 Unicode 码点计数。来件原始范围按字节计数。
- 素材目录含 book、ownership 和 media。素材登记 id、languages、duration、received、可选 withdrawn 及可用区间 available。窗口允许合并相邻区间。引文需同语种且全程可用。文字声明相互重叠时暂停争议引文。重复来件与冲突正文分别登记。

## 使用

依赖准备好后执行 npm run build，再用 npm run desk -- --help 查看各命令字段。preview 预览，issue 保存不可覆盖的版面审核档，verify 从同一份清单和目录复算。trace 复核具体来件字节，compare 比较两期的条目，explain 展开来件和选材变化。

desk 列出编辑待办和可用引文。bundle 按实际需用素材的 ID 核对文件和可交付容量。同一份素材只占用一次预算。资产清单 assets 每项含 id、file、字节 length、SHA-256 hash。verify-bundle 以同一签发稿和资产清单重算分发清单。

npm test 执行全部测试。npm run acceptance 取合成来件签发两个期次，复验素材选择及原件。

## 排版与巡展

check-pages 校验纸本打样的 panel 和原档中的文章、版次、引文和所选素材。打样文件版本为 gazette-pages/1，带 book、report 摘要及 proofs，每条含 article、revision、passage、from、to、page、panel、medium、checkedAt。对同一签发稿，冲突页、旧版说明和候选素材调换分别登记。

errata 接收 gazette-errata/1 格式的独立纠误通知和编辑复核。只接受与签发档及确切原文相符的通知，不会重写存档。格式字段可在 src/errata.ts 查看。

exhibit 使用已验证的打样和媒体文件规划路线。gazette-exhibit/1 路线计划包含 programme、budget 和 routes。路线包含 id、required、pages 及可选 panels，后者逐项列出 page 和必须实际验证的 panel。先处理必需路线，直到整条路线可办才记占用；已选过的文件不重复收费。issue-exhibit、verify-exhibit 和 compare-exhibits 用于签发、复验和比较路线记录。

## 巡展盘与字幕许可

tour 为可周转巡展盘选择同时满足实际节目范围、设备接收条件和字幕授权的发布形态，并签发同一次外展包。三份输入均为 UTF-8 JSON，cutoff 为送达分钟：

- 路线计划 `gazette-tour/1`：含 package、work、capacity（展务给出的盘容量字节）、devices 和 routes。devices 每项有 id 与 accepts（设备实际接收的 release id 有序列表，乙方设备只收另一版时只列该版）。routes 每项有 id、required、device（引用 devices.id）和 subtitles；subtitles 是每项必要字幕 `{id, start, stop}`，半开时间坐标按节目时间轴计数，id 路线内唯一。
- 发布形态目录 `gazette-releases/1`：登记同一 work 同名（name 可含中文）但经不同审核的发布形态 releases，每项含 id、name、file（清单目录内相对路径）、length、SHA-256 hash、话语范围 scope（半开区间，相邻区间自动合并）和可选 audit 审核标识。同名但 hash 不同即互不兼容的不同版本，文件大小与 scope 都可不同。
- 字幕审批送达 `gazette-subtitles/1`：deliveries 是分块送达的完成证据，每项含 id（证据身份）、release（实际绑定的发布版本）、received（送达分钟）和 covers（该份许可授权的字幕区间）。只有 received 不晚于 cutoff 的送达参与核对；同一证据 id 内容冲突的重复送达整体隔离，不参与覆盖。

规划按 required 优先、id 排序逐条路线处理：枚举该路线设备 accepts 的发布版本，对每个版本实测文件（realpath 限定在清单目录内，核对常规文件、字节数、流式 SHA-256 与读取期间稳定性），再核对 release.scope 是否覆盖每条必要字幕，以及是否存在**绑定到同一 release** 且单份 covers 完整包含该字幕区间的完成送达。不同版本各自的半组字幕永不拼接；每个候选输出 groupState（complete/partial/none）、逐条字幕的证据 id 与完整 unresolved。候选全部条件满足后，才按包内已计字节判断新增内容是否使总和超过 capacity，取设备接受序中第一个可装下的候选；否则路线 approved=false，reason 为 file_unverified、programme_scope、missing_subtitle_evidence 或 byte_budget。任一必需路线未办成时 packageState 为 required_route_pending，绝不签成完整可用。

装盘结果的 evidence 逐项给出每条必要字幕对应的路线、cue、绑定 release、完成送达证据 id 与 received；files 是实际带走的清单，按实测内容 SHA-256 去重：完全相同的文件（无论被几个 release id、几条路线引用）只占一份 length，sources 保留全部 release/file 引用；hash 不同的同名版本分别列项、分别计字节。所有清单字节之和等于 bytes 且不超过 capacity，档案加载时复算 route.committedBytes 之和、manifest 长度之和与 capacityRemaining 的一致性。

命令：`tour`（或别名 `tour-disk`）只复算并输出计划；`issue-tour`（别名 `issue-tour-disk`）把结果封成不可覆盖的 `gazette-tour-archive/1` 签发档（checksum 覆盖整份 tour）；`verify-tour`（别名 `verify-tour-disk`）以同一组 plan/releases/subtitles 和档内 cutoff 复算；`compare-tours`（别名 `compare-tour-disks`）比较同一 package、同一 work 且 cutoff 不倒退的两期档案，给出路线决定更新与按内容 hash 的文件增减。字段见 `npm run desk -- --help`。
