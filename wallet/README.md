# wallet

有状态的账本：可用 / 冻结 / 总额、订单维度的统一释放、存储层非负约束、带符号流水对账。`node --test` 跑自检。

## 三个数

```js
w.balance   // { available, frozen, total }
w.display() // [{ key: 'available', ... }, { key: 'frozen', ... }, { key: 'total', ... }]
```

展示顺序固定为可用 → 冻结 → 总额。

## 统一释放

```js
w.hold(orderId, amount)      // 下单冻结，按订单号记账
w.release(orderId, ok)       // 唯一出口：ok=true 结算扣减；ok=false 解冻回可用
```

- 支付成功、支付失败、订单超时、退款都调 `release`，两条路径不会各写一遍冻结逻辑。
- 同一订单重放两次返回相同余额（`replay: true`）；成败相反的第二次调用返回 `conflict`，余额不动。
- 同号不同额的冻结返回 `order_conflict`，避免一笔订单冻结两次。

## 存储层约束

所有写入走同一个 `commit`：先算提交后的三个值，任一小于零就返回 `negative_balance` 且整笔不落库。并发下两个回调一解冻一扣减，冻结不会被减成负数。

## 对账

```js
w.reconcile() // { ok, total: { flows, actual, diff }, frozen: { flows, actual, diff } }
```

流水每条带方向（入账为正、扣减解冻为负），对账求代数和。免费即正负都计、按绝对值求和的写法必然对不平。结算会写两条负向流水：`frozen` 桶一条、`total` 桶一条。
