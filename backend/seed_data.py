from db import get_conn, now_iso
import json


def seed_initial_data() -> None:
    """Seed an example bank for Electronic Information Engineering on first run."""
    with get_conn() as conn:
        count = conn.execute("SELECT COUNT(*) FROM banks").fetchone()[0]
        if count > 0:
            return

        ts = now_iso()
        cur = conn.execute(
            "INSERT INTO banks (name, subject, description, created_at) VALUES (?, ?, ?, ?)",
            (
                "电子信息工程 · 示例精选",
                "综合",
                "包含电路分析、模拟电子技术、数据结构的单选/填空/简答/画图示例题，无需配置 API 即可体验刷题与数位板画图。",
                ts,
            ),
        )
        bank_id = cur.lastrowid

        samples = [
            {
                "qtype": "single",
                "subject": "电路",
                "chapter": "动态电路",
                "difficulty": 2,
                "prompt": "在一阶 RC 串联电路零输入响应中，若将电容 $C$ 增大为原来的 $2$ 倍，电阻 $R$ 减小为原来的 $1/2$ 倍，则电路的时间常数 $\\tau$ 将（ ）。",
                "options": [
                    "A. 增大为原来的 4 倍",
                    "B. 减小为原来的 1/4 倍",
                    "C. 保持不变",
                    "D. 增大为原来的 2 倍",
                ],
                "answer": "C",
                "analysis": "一阶 RC 电路时间常数 $\\tau = RC$。当 $C' = 2C$、$R' = R/2$ 时，$\\tau' = R'C' = (R/2)(2C) = RC = \\tau$，保持不变。",
                "rubric": "",
                "tags": ["一阶电路", "时间常数"],
            },
            {
                "qtype": "single",
                "subject": "模电",
                "chapter": "集成运算放大器",
                "difficulty": 2,
                "prompt": "理想运算放大器工作在**线性区**时，具有的两个重要基本特征是（ ）。",
                "options": [
                    "A. 虚短和虚地",
                    "B. 虚短和虚断",
                    "C. 虚断和饱和",
                    "D. 虚地和截止",
                ],
                "answer": "B",
                "analysis": "理想运放开环增益 $A_{od} \\to \\infty$，在线性区（通常有负反馈）时 $u_+ \\approx u_-$（**虚短**）；输入电阻 $R_i \\to \\infty$，因此 $i_+ \\approx i_- \\approx 0$（**虚断**）。注意“虚地”仅在同相端接地时才成立。",
                "rubric": "",
                "tags": ["运放", "虚短虚断"],
            },
            {
                "qtype": "fill",
                "subject": "数据结构",
                "chapter": "排序与复杂度",
                "difficulty": 2,
                "prompt": "在快速排序、归并排序、堆排序三种排序算法中，属于**稳定排序**的是______；最坏情况下时间复杂度仍为 $O(n\\log n)$ 的是______（多个空请用 `||` 分隔，或直接分别填写，若答案含多个请看提示）。",
                "options": [],
                "answer": "归并排序 || 归并排序和堆排序;归并排序、堆排序;归并和堆;堆排序和归并排序",
                "analysis": "归并排序在合并时相等元素保持原有相对次序，是稳定排序（快速排序和堆排序不稳定）。最坏时间复杂度：快排 $O(n^2)$，归并排序和堆排序均为 $O(n\\log n)$。",
                "rubric": "",
                "tags": ["排序", "复杂度"],
            },
            {
                "qtype": "fill",
                "subject": "电路",
                "chapter": "正弦稳态电路",
                "difficulty": 2,
                "prompt": "某 RL 串联交流电路，电阻 $R = 3\\,\\Omega$，感抗 $X_L = 4\\,\\Omega$，则电路的复阻抗模 $|Z| =$ ______ $\\Omega$。",
                "options": [],
                "answer": "5",
                "analysis": "复阻抗 $Z = R + jX_L = 3 + j4\\,\\Omega$，其模 $|Z| = \\sqrt{3^2 + 4^2} = 5\\,\\Omega$。",
                "rubric": "",
                "tags": ["复阻抗", "正弦稳态"],
            },
            {
                "qtype": "short",
                "subject": "数据结构",
                "chapter": "二叉树",
                "difficulty": 3,
                "prompt": "已知一棵二叉树的**前序遍历**序列为 `A B D E C F`，**中序遍历**序列为 `D B E A F C`。请：\n1. 写出该二叉树的**后序遍历**序列；\n2. 简述你是如何确定左右子树的。",
                "options": [],
                "answer": "后序遍历序列为：D E B F C A。",
                "analysis": "前序首元素 A 为根；在中序中 A 左侧 `DBE` 为左子树，右侧 `FC` 为右子树。递归可得：左子树根 B，左孩子 D，右孩子 E；右子树根 C，左孩子 F。故后序（左-右-根）为 `D E B F C A`。",
                "rubric": "1. 正确指出根结点 A 及左右子树划分（30分）\n2. 正确推导出左右子树结构（30分）\n3. 后序遍历序列完全正确为 D E B F C A（40分）",
                "tags": ["二叉树", "遍历"],
            },
            {
                "qtype": "short",
                "subject": "模电",
                "chapter": "放大电路",
                "difficulty": 3,
                "prompt": "简述在共射极放大电路中，静态工作点 $Q$ 设置**过高**和**过低**分别会产生什么非线性失真？应该如何通过调节基极偏置电阻 $R_b$ 来消除？",
                "options": [],
                "answer": "Q点过高产生饱和失真（输出波形负半周削顶），应增大 Rb；Q点过低产生截止失真（输出波形正半周削顶），应减小 Rb。",
                "analysis": "共射电路输入与输出反相：饱和失真时三极管进入饱和区，集电极电位无法继续降低（负半周削底）；增大 $R_b$ 可减小 $I_{BQ}$ 使 $Q$ 点下移。截止失真时正半周削顶；减小 $R_b$ 可增大 $I_{BQ}$ 使 $Q$ 点上移。",
                "rubric": "1. Q点过高 -> 饱和失真，负半周削底/削顶说明正确（35分）\n2. Q点过低 -> 截止失真，正半周削顶说明正确（35分）\n3. 调节 Rb 方向正确：饱和增大 Rb，截止减小 Rb（30分）",
                "tags": ["共射放大", "静态工作点", "失真"],
            },
            {
                "qtype": "drawing",
                "subject": "模电",
                "chapter": "集成运算放大器",
                "difficulty": 3,
                "prompt": "请使用数位板**画出反相比例运算电路的原理图**（使用理想运放、输入电阻 $R_1$、反馈电阻 $R_f$），标明输入端 $u_i$、输出端 $u_o$、反相端 `(-)` 与同相端 `(+)` 的接地连接，并在图旁写出闭环电压增益 $A_u = u_o / u_i$ 的表达式。",
                "options": [],
                "answer": "标准反相比例运算电路：ui 经 R1 接运放反相输入端(-)，同相输入端(+)接地，Rf 跨接在反相输入端(-)与输出端 uo 之间。闭环增益 Au = -Rf / R1。",
                "analysis": "利用虚短（$u_- = u_+ = 0$）和虚断（$i_- = 0$），输入电流 $u_i / R_1$ 全部流过反馈电阻 $R_f$，故 $u_o = -(R_f/R_1)u_i$。",
                "rubric": "1. 运放符号及 (-)/(+) 输入端极性标注正确（25分）\n2. ui 经 R1 接到反相端(-)，同相端(+)接地（30分）\n3. 反馈电阻 Rf 连接在反相端(-)与输出端 uo 之间（25分）\n4. 增益公式 Au = -Rf/R1 正确（含负号）（20分）",
                "tags": ["运放画图", "反相比例"],
            },
            {
                "qtype": "drawing",
                "subject": "数据结构",
                "chapter": "哈夫曼树",
                "difficulty": 3,
                "prompt": "已知叶子结点的权值集合为 `{2, 4, 5, 7}`，请使用数位板（可开启网格与直线/圆圈工具）**画出对应的哈夫曼树（Huffman Tree）**，标出各内部结点和叶子结点的权值，并计算该树的**带权路径长度 WPL**。",
                "options": [],
                "answer": "合并顺序：(2+4)=6 -> (5+6)=11 -> (7+11)=18。WPL = 7×1 + 5×2 + 2×3 + 4×3 = 7 + 10 + 6 + 12 = 35。",
                "analysis": "每次选取当前权值最小的两棵树合并：2 和 4 得 6；剩余 {5, 6, 7} 取 5 和 6 得 11；最后取 7 和 11 得根 18。WPL = (2+4)×3 + 5×2 + 7×1 = 35。",
                "rubric": "1. 每次合并最小两权值的树结构正确（根18，子树7和11；11下挂5和6；6下挂2和4）（60分）\n2. 结点权值标注清晰（15分）\n3. WPL 计算过程与结果 35 正确（25分）",
                "tags": ["哈夫曼树", "WPL", "画图"],
            },
        ]

        for s in samples:
            conn.execute(
                """
                INSERT INTO questions (
                    bank_id, qtype, subject, chapter, difficulty,
                    prompt, options_json, answer, answer_source,
                    analysis, rubric, image_path, source_file, tags_json,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    bank_id,
                    s["qtype"],
                    s["subject"],
                    s["chapter"],
                    s["difficulty"],
                    s["prompt"],
                    json.dumps(s["options"], ensure_ascii=False),
                    s["answer"],
                    "manual",
                    s["analysis"],
                    s["rubric"],
                    "",
                    "内置示例",
                    json.dumps(s["tags"], ensure_ascii=False),
                    ts,
                    ts,
                ),
            )
