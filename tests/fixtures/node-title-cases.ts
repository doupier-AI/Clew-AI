// Fixed titles returned by the original phase-eight model calls.
export const nodeTitleCases = [
  {
    "model": "GPT",
    "step": "M3",
    "question": "就这处判断，我想知道有可靠参考值时怎样分别估计系统偏差和随机波动。只有3次测量，能否断言方法在所有温度下都同样表现？",
    "generatedTitle": "系统偏差与随机波动的估计及三次测量的外推局限",
    "persistedTitle": "样本标准差衡量的是测量值围绕自身平均值的离散程度，不衡量这个平均值离真实值有多远。",
    "actualCallId": "0003-f23e868b-0744-463e-92e2-028d3b15e123"
  },
  {
    "model": "GPT",
    "step": "P2",
    "question": "沿用刚才代码，如果三个read分别等待3、1、2秒，gather返回列表的顺序会变成完成顺序吗？总等待时间大致是多少？",
    "generatedTitle": "asyncio.gather：不同等待时长下的返回顺序与总耗时",
    "persistedTitle": "在这段代码中，**`serial()` …",
    "actualCallId": "0028-4c76a837-411d-42dc-b2a6-6e8c408ac8c6"
  },
  {
    "model": "GPT",
    "step": "P3",
    "question": "换个问题，不沿用异步代码。为什么Python里all([])是True而any([])是False？请从这两个函数的判定规则解释。",
    "generatedTitle": "Python 中 all([]) 为 True、any([]) 为 False 的判定规则",
    "persistedTitle": "在这段代码中，**`serial()` …",
    "actualCallId": "0002-f0b798d1-7deb-4a13-9f06-b0a57c654960"
  },
  {
    "model": "DeepSeek",
    "step": "M3",
    "question": "就这处判断，我想知道有可靠参考值时怎样分别估计系统偏差和随机波动。只有3次测量，能否断言方法在所有温度下都同样表现？",
    "generatedTitle": "系统偏差与随机波动估计及3次测量的外推局限",
    "persistedTitle": "稳定（标准差小）只说明重复性好",
    "actualCallId": "0004-2bf5f58a-1cc7-41fb-85a1-ac31aaaf5fe8"
  },
  {
    "model": "DeepSeek",
    "step": "P3",
    "question": "换个问题，不沿用异步代码。为什么Python里all([])是True而any([])是False？请从这两个函数的判定规则解释。",
    "generatedTitle": "空集上的全称与存在量词：all/any判定规则",
    "persistedTitle": "**结论：** 这段代码里，`seria…",
    "actualCallId": "0040-3352f773-16d0-4964-abee-3a9c5a640b41"
  }
] as const;
