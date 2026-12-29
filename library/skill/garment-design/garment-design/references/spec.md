# 设计输入与保留式改款

由 AI 将用户语言转换为 JSON。没有用户尺寸时，使用基准体型并在简报中说明。尺寸为 cm，角度为度。输出的 `design.json` 是补齐默认值后的可复现设计，改款以它为准。默认审版主体为衣服；需要看上身或明确提供人体时加入模型。

## 最短样例

```json
{
  "title": "石楠 · 格纹短外套",
  "code": "HEATH-01",
  "revision": "v01",
  "brief": "落肩短外套，立领和袋盖用松绿色，细格纹跨过胸前。",
  "features": ["领口与袖口呼应", "两侧有盖贴袋"],
  "palette": {"main":"#DACCB6", "contrast":"#354C46", "trim":"#734024"},
  "fabric": "wool",
  "prints": {"main":{"kind":"plaid","repeat_cm":22,"seed":17}},
  "pieces": [
    {"type":"jacket","length":56,"sleeve":54,"ease":17,"closure":"zip","pocket":"patch"}
  ]
}
```

`title` 和非空的 `pieces` 必填。`features`、`assumptions`、`changes`、`limits` 是短文本数组。只写实际建模的设计要点。额外字段会报错，避免默默漏掉用户需求。

- `measurements` 指人体，默认 `{"chest":88,"waist":72,"hip":96,"shoulder":40,"torso":42,"neck":36}`。`shoulder` 是肩宽，`torso` 是肩至腰的垂直距离。基准尺寸是设计假设。未读取模型时，不宣称已量体。
- `palette` 是材料标识至 `#RRGGBB` 的映射。内置主料 `main`、拼色 `contrast`、滚边 `trim`、五金 `metal`、里布 `lining`、明线 `thread`，可追加英文材料键。键名 `form` 保留。`fabric` 支持 `cotton linen wool denim silk satin leather nylon knit`，为近似面料预设。颜色和物性独立。图案见 [面料与试衣](fitting.md)。
- 一件套通常对应一个条目；多件穿搭分别定义条目。`colors` 可以按单件重定向材料，例如 `{"main":"trouserBlue","trim":"thread"}`，目标键在 palette 中定义。`offset` 是 [横向,纵深,高度] 位移。多件共同参与碰撞，不能让上衣和裤腰重叠穿插。先从各件的长度和松量解决，只有陈列分开展示时才横移。配套但不要求同穿也可分别生成，统一款号及材质配置。

## 基础版型

下表为可组合的起点。按具体设计设置参数，每一类只接受列出的字段和通用 `type colors offset`。参数绝对值是数字样衣的设计值，受重力与松量影响的最终投影尺寸会不同。

| type | 适用与可用字段 |
| --- | --- |
| `top` | 衬衫、无袖背心、针织衫等。`length` 肩到下摆，`sleeve` 肩至袖口长度（0 无袖，常规袖长 ≥9），`ease` 胸围放量，`shape` 0 宽直至 1 收腰，`neck_style` 取 crew/v/shirt/stand/sailor，`closure` 取 none/zip/buttons/double，`pocket` 取 none/chest/patch |
| `jacket` | 短外套或长外套。字段同 top，默认立领、拉链、长袖、贴袋。门襟为闭合造型。敞开式、驳头等需构造独立前片 |
| `dress` | 肩至下摆的 `length`，衣身字段同 top。腰口衔接裙身，另用 `hem layers pleats back_drop band` |
| `skirt` | `length` 腰至裙底，`ease` 腰围放量，`hem` 名义下摆一周长度，`layers` 1 到 3，`band` 下沿撞色带宽，`back_drop` 后摆加长，`pleats` 设计褶数，默认无预折 |
| `cape` | 领口向下的披风。字段同 skirt，`ease` 加在颈围上，左右开襟，后中相接 |
| `trousers` | 直筒、长短裤、工装、阔腿。`length` 从腰头至裤口，`rise` 裆深，`hem` 单腿脚口一周，`pleats` 每侧 0–2 道前褶，默认 0，`ease` 臀围放量，`pocket` 为 none/slant/cargo |
| `custom` | `params` 为本次自定义参数，配套 `--builder` 运行。用于全新品类、特殊剪裁、异形部件与结构性配饰，参阅 [自定义裁片](custom.md) |

裁片尺寸或范围错误时看 `scripts/design.py` 中的规则。额外省道、内袋袋布、可动扣眼等若是硬性需求，须单独建模；不能仅以装饰线代替结构。补齐的模板参数不得覆盖参考图或用户的保留要求。

## 改版

例如上一版肩至袖口 54 cm，要求缩短 5 cm，其他不变。AI 自己算到 49 cm，写以下新文件，不重复输入整件服装。

```json
{"revision":"v02","changes":["袖长从 54 cm 改为 49 cm"],"edits":{"pieces.0.sleeve":49}}
```

```sh
uv run --script "$SKILL/scripts/generate.py" "$JOB/patch.json" --base "$JOB/v01" --out "$JOB/v02"
uv run --script "$SKILL/scripts/compare.py" "$JOB/v01" "$JOB/v02" --revision --out "$JOB/comparison"
```

`edits` 按点路径写具体字段，数组下标从 0 起。换主料可修改 `palette.main`。替换整组图案可编辑 `prints`。大改款可复制归一化 JSON 到新的输入文件，清楚标明哪些结构重做。不要让未改变的款号、材料或角色漂移。改版带模型时仍传原 `--avatar`，自定义结构仍传本次确认过的 `--builder`，本地图案仍传 `--tile`；可用原版导出的 `fabric-材料名.png`。模型或版型变化后重新计算物理，不直接复用前版的布面缓存。
