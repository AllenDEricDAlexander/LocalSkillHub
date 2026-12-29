# 自定义剪裁

需要新的品类、领袖构造、披挂、异形结构或局部装饰时，AI 在作业目录创建独立的 `recipe.py`。对可组合的局部可以复用 `scripts/upper.py`、`shapes.py`、`trousers.py` 的构造函数。优先编写本次款式的小配方，避免修改已安装 Skill。只执行了解且信任的本地代码，参考附件本身不等于可执行配方。

```json
{"title":"斜裁围领","pieces":[{"type":"custom","params":{"drop":21,"back":9}}],
 "fabric":"silk","simulation":{"method":"relax","frames":14}}
```

```python
from math import cos, sin, pi

def build(d, body, params):
    # One continuous bias-cut cowl, closed by its back seam.
    n, rows = 64, 18
    neck = body["neck"] + 12
    grid, paper = [], []
    for j in range(rows+1):
        v=j/rows
        ring,flat=[],[]
        for i in range(n+1):
            u=i/n
            a=2*pi*(u-.5)
            drop=params["back"]+(params["drop"]-params["back"])*(1+cos(a))/2
            width=neck+v*55
            r=width/(2*pi)
            ring.append((r*sin(a),-r*cos(a),body["torso"]+4-v*drop))
            flat.append(((u-.5)*width,v*drop))
        grid.append(ring)
        paper.append(flat)
    cuff=d.panel("斜裁围领",grid,paper,pins=[(0,i) for i in range(n+1)])
    d.sew("后中",cuff,"left",cuff,"right")
    d.zone(cuff,"contrast",rows=(.88,1))
    d.curve("领口包边",grid[0],.14,"trim",closed=True)
```

```sh
uv run --script "$SKILL/scripts/generate.py" "$JOB/brief.json" --builder "$JOB/recipe.py" --out "$OUT"
```

## 几何约定

- `build(d, body, params)` 向 `d` 追加几何。`body` 是补完后的基础尺寸，`params` 是该条目的参数。多种定制款共用脚本时用参数分派。单位 cm。X 朝画面右，−Y 朝正面相机，Z 向上，腰中心为 (0,0,0)。
- `id = d.panel(name, xyz, xy, material="main", pins=[(row,col),...], layer=0)`。`xyz` 和 `xy` 是行列数相同的二维采样表，元素分别为三元组和二元组。至少 2×2。将异形裁片分解为相连的规则参数面，用曲线、截面采样或双线性插值控制边界。检查格网无折叠、零长边和反向扭转。纸样坐标决定 UV，不能每帧按世界空间重新投影。
- `d.sew(name, id_a, edge_a, id_b, edge_b)` 按给定的顺序逐点连接。边可以为 `top bottom left right` 或连续边界顶点索引列表。端点顺序以空间邻接为准，需要时反转其中一边。边界采样数相等，不能把同一段重复缝合。非等长缝须先按刀口分段，再沿弧长配准并说明吃势。
- `d.zone(id,material,rows=(0,1),cols=(0,1))` 按实际布面分区，折叠很深的下摆优先使用分区。`d.patch(name,grid,material)` 是单独的贴袋、贴布等。`d.curve(name,points,radius,material,closed=False)` 画明线或包边。`d.button(name,center,normal,radius,thickness,material)` 做扣件。`d.carry(detail_point,anchor)` 把硬挺辅料绑定到指定布面基点。辅料随底布运动，独立受力的部件应做成单独 panel。
- 物理模式要有合理的固定点及支撑。没有外部人台时，可用 `d.support(name,xyz)` 构造碰撞体，网格环自上而下，每环从上方看逆时针排列且不重复首点。接入实际模型时由其表面取代近似支撑。
- 如果造型超出规则采样可承载范围，AI 自行用后台几何脚本实现特定组件并重新验证，维护造型、纹样和导出的一致性。无法真实实现的细节标作未验证。

