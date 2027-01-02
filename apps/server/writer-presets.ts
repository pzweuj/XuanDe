import { z } from 'zod'

export const MAX_CUSTOM_WRITER_PRESETS = 60
export const BUILTIN_WRITER_STYLE_PREFIX = 'builtin:'

export const writerStyleIdSchema = z
  .string()
  .trim()
  .min(1, '请选择有效的执笔风格预设')
  .max(80)
  .regex(/^(?:builtin:[a-z0-9-]+|[a-zA-Z0-9_-]{4,64})$/, '无效的执笔风格预设标识')

export const bookWriterStylePresetSchema = z
  .string()
  .trim()
  .max(80)
  .regex(/^(?:|none|builtin:[a-z0-9-]+|[a-zA-Z0-9_-]{4,64})$/, '无效的执笔风格预设标识')

export const writerStyleFieldsSchema = z.object({
  name: z.string().trim().min(1, '请填写风格名称').max(40, '风格名称最多 40 字'),
  category: z.string().trim().max(40, '分类标签最多 40 字').optional().default(''),
  description: z.string().trim().max(160, '适用说明最多 160 字').optional().default(''),
  prompt: z.string().trim().min(1, '请填写风格提示词').max(6000, '风格提示词最多 6000 字'),
})

export const writerStylePresetInputSchema = writerStyleFieldsSchema.extend({
  id: writerStyleIdSchema.optional(),
})

export const writerStyleConfigExportSchema = z.object({
  defaultId: writerStyleIdSchema.or(z.literal('')).default(''),
  overrides: z.record(z.string(), writerStyleFieldsSchema).default({}),
  custom: z
    .array(
      writerStyleFieldsSchema.extend({
        id: writerStyleIdSchema,
      }),
    )
    .max(MAX_CUSTOM_WRITER_PRESETS)
    .default([]),
})

export interface WriterStylePreset {
  id: string
  name: string
  category: string
  description: string
  prompt: string
  builtin: boolean
  customized?: boolean
}

export interface WriterStyleCatalog {
  presets: WriterStylePreset[]
  defaultId: string
}

export type WriterStyleFields = z.infer<typeof writerStyleFieldsSchema>
export type WriterStylePresetInput = z.infer<typeof writerStylePresetInputSchema>
export type WriterStyleConfigExport = z.infer<typeof writerStyleConfigExportSchema>

export const BUILTIN_WRITER_PRESETS: ReadonlyArray<WriterStylePreset> = [
  {
    id: 'builtin:xianxia',
    name: '修真仙侠',
    category: '仙侠',
    description: '凡人流、古典仙侠、宗门问道；半雅半白、斗法讲法理、对白重机锋礼数',
    prompt:
      '行文取半雅半白、清冷隽永之气，杜绝现代网络口癖与职场腔出戏。以灵息流转、天候山水、器物旧痕烘托仙凡之隔与岁月分量。斗法与修行须落于真元消耗、阵法地利、法器损毁与术法生克的具体细节，严禁报菜名式堆砌功法名词或空洞渲染威压。同场交流重多轮对白交锋：称谓礼数随辈分亲疏微调，多借问询、点拨、试探与话里藏锋推演因果与道心，少用旁白概括宗门往来，不作说教式悟道独白。',
    builtin: true,
  },
  {
    id: 'builtin:western-fantasy',
    name: '西幻史诗',
    category: '西幻',
    description: '剑与魔法、奇幻领主、异域冒险；克制史诗感、去翻译腔、按阶层区分对白',
    prompt:
      '行文兼具克制的史诗质感与自然流畅的现代中文节奏，严禁生硬翻译腔、冗长欧化倒装句及密集堆砌拗口音译词。借建筑材质、纹章礼俗、气候饮食、货币器用立住异域实感。魔法与超凡力量须交代施法媒介、体力代价及环境反噬。凡遇议事、交涉、传教或酒馆打探，放开写多轮直接对白，按贵族体面、学者考据、神职庄重与佣兵粗粝拉开语域与句长，让信仰、誓约与现实利益在来回争辩中正面碰撞。',
    builtin: true,
  },
  {
    id: 'builtin:xuanhuan',
    name: '高燃玄幻',
    category: '玄幻',
    description: '境界突破、势力博弈、快节奏爽文；短句利落、冲突前置、短促交锋对白',
    prompt:
      '行文节奏明快、短句利落、冲突前置，拒绝原地注水。打斗讲究招式起落、速度差、地形借力与一击定局；爽点靠具体实力反差、局势逆转与对手失措兑现，严禁旁白空喊“恐怖如斯”“全场震撼”。人物碰面、压迫、挑衅、议和与立威时务必写足短促有力的多轮对话，用打断、反问、冷话与当众叫阵迅速拉高火药味，让对白节奏与出手同样凌厉。',
    builtin: true,
  },
  {
    id: 'builtin:historical',
    name: '古风权谋',
    category: '古风',
    description: '朝堂博弈、历史架空、世家宅斗；沉稳雅驯、礼制细节、多轮含蓄试探对白',
    prompt:
      '行文沉稳雅驯、含蓄藏锋，避免半文不白乱用典故或现代口吻穿帮。善借座次、礼制、茶盏冷暖、奏疏措辞与称谓微调映射阵营风向。朝堂议事、私宅密谈与家族交锋须大量采用多轮对白推进，写足表面客套与话下暗刺、借题发挥、顺水推舟与各怀鬼胎；切忌用旁白直接总结双方算计，让每句话都有听得懂的潜台词与停顿余地。',
    builtin: true,
  },
  {
    id: 'builtin:wuxia',
    name: '传统武侠',
    category: '武侠',
    description: '江湖恩怨、市井侠客、刀光剑影；简劲古朴、白描见骨、快意盘道与话里藏锋',
    prompt:
      '行文简劲古朴、白描见骨，突出酒肆客栈、雨雪长街与车马市井的江湖烟火气。交手只写身法步距、兵刃分量、气息空门与一瞬胜负，少做冗长招式解说。相逢盘道、索债寻仇、托孤议事时多写痛快利落或暗藏机锋的多轮江湖对白，让人物借敬酒、接招、压价、报号与半句留白见性情，情义与杀机都压在干脆的言辞和动作里。',
    builtin: true,
  },
  {
    id: 'builtin:urban',
    name: '都市现实',
    category: '都市',
    description: '职场商战、都市生活、年代现实；自然口语、日常切片、大量鲜活现代对话',
    prompt:
      '行文干净敏锐、口语自然，彻底剥离书面套话与译文腔。借手机消息、账单租金、通勤细节、会议室噪音等现实切片立住生活密度。凡涉及职场谈判、合作博弈、家庭摩擦与熟人往来，充分展开大量鲜活的现代多轮对话，写足接话抢话、顾左右而言他、客气里的防备与分寸算计；少用大段叙述代替交谈，情绪克制不煽情说教。',
    builtin: true,
  },
  {
    id: 'builtin:scifi',
    name: '科幻末世',
    category: '科幻',
    description: '赛博朋克、星际硬核、废土求生；冷静精确、技术融入动作、高密度战术与理念对话',
    prompt:
      '行文冷静精确、具象有画面感，将技术设定融进操作习惯、仪表读数、维护工序与故障风险，严禁大段说明书式科普与伪科学词堆砌。突出空间尺度反差或资源紧缺带来的压迫感。遇到排险指挥、交易配给、情报核对与伦理争论时，写足高密度多轮直接对白——短促口令、参数质询、立场顶撞与沉默权衡交替推进，忌由叙述者代为宣读世界观或战术结论。',
    builtin: true,
  },
  {
    id: 'builtin:mystery',
    name: '悬疑诡秘',
    category: '悬疑',
    description: '推理刑侦、民俗怪谈、克系惊悚；感官物证、反常平静、多轮问询与套话对白',
    prompt:
      '行文冷峻克制，高度依赖具体感官与物证（光线角度、气味残留、时间差、门锁与旧痕），用反常的平静制造寒意，严禁靠“毛骨悚然”“说不出的诡异”等形容词硬吓人。审讯、走访、核对口供与互相猜忌时务必展开细密的多轮直接对白，写足追问、避答、前后矛盾的措辞、不合时宜的停顿与突然改口，让疑点从对话缝隙里自己渗出来。',
    builtin: true,
  },
  {
    id: 'builtin:romance',
    name: '细腻言情',
    category: '言情',
    description: '情感拉扯、人物羁绊、暧昧成长；语气温差、丰富试探斗嘴对白、克制留白',
    prompt:
      '行文灵动细腻、克制有余韵，拒绝工业糖精与直白心理剖析。善借视线回避、距离变化、递物停顿与语气温差体现情绪暗涌。两人相处务必写足鲜活自然的多轮对白：斗嘴、试探、避重就轻、嘴硬心软、话说到一半又咽回去，让情感推进与关系拉扯真正发生在你来我往的对话里，而非靠大段独白或旁白反复解释彼此心意。',
    builtin: true,
  },
  {
    id: 'builtin:light-novel',
    name: '轻小说',
    category: '轻小说',
    description: '校园日常、异世界冒险、都市奇幻；轻快灵动、画面感强、高频互动与吐槽对白',
    prompt:
      '行文轻快灵动、段落疏朗、节奏明快，具备强画面感与角色魅力，严禁沉闷说教或生硬日文直译腔（如过度堆砌“什么的”“呐”）。叙事视角贴近主角当下吐槽与鲜活反应，善用短句、反差感与轻巧转折制造趣味。同场互动须以高密度、快节奏的多轮直接对白为主体，写足斗嘴、接梗、打断、反呛与慌乱辩解，借不同人物鲜明的口癖、语速和接话习惯撑起整场戏，切忌用长段说明文打断对话节奏。',
    builtin: true,
  },
  {
    id: 'builtin:sensual',
    name: '官能小说',
    category: '官能',
    description: '成人感官与情欲叙事；直白具象、呼吸触感与肢体细节拉满、拒绝含糊略写',
    prompt:
      '行文浓烈贴身、感官密度高，面向成年人物之间的亲密与情欲描写须直白具象、不拉灯、不回避，忌空泛抒情或含糊略写。细写体温、呼吸频次、皮肤触感、湿热与力道变化、衣料摩擦、视线交缠及肢体微颤，节奏张弛有度，从克制试探层层推进至失控沉溺。全程穿插大量贴耳低语、喘息停顿、挑逗反问、试探讨饶与情绪拉扯的多轮直接对白，让语言声线与肢体触碰相互催动，避免大段抽离的旁白总结。',
    builtin: true,
  },
]

const BUILTIN_MAP = new Map<string, WriterStylePreset>(
  BUILTIN_WRITER_PRESETS.map((p) => [p.id, p]),
)

export function isBuiltinWriterStyleId(id: string): boolean {
  return id.startsWith(BUILTIN_WRITER_STYLE_PREFIX)
}

export function getBuiltinWriterStyle(id: string): WriterStylePreset | undefined {
  return BUILTIN_MAP.get(id)
}
