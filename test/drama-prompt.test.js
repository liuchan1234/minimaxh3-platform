import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStoryboardMessages } from '../src/lib/llm.js';

const messages = (options = {}) => buildStoryboardMessages({
  story: '雨夜，医生拦住家属。',
  characters: [{ name: '苏晚', description: '医生' }],
  ...options
});

const systemOf = (options) => messages(options)[0].content;
const userOf = (options) => messages(options)[1].content;

test('三种节奏写进提示词，并带上各自的镜头/对白倾向', () => {
  const relaxed = `${systemOf({ pacing: '舒缓' })} ${userOf({ pacing: '舒缓' })}`;
  assert.match(relaxed, /节奏：舒缓/);
  assert.match(relaxed, /参考区间 60–100 秒/);
  assert.match(relaxed, /6–10 镜/);
  assert.match(relaxed, /对白少而克制/);

  const compact = `${systemOf({ pacing: '紧凑' })} ${userOf({ pacing: '紧凑' })}`;
  assert.match(compact, /节奏：紧凑/);
  assert.match(compact, /参考区间 20–40 秒/);
  assert.match(compact, /3–6 镜/);
  assert.match(compact, /对白更密/);

  const standard = `${systemOf({ pacing: '标准' })} ${userOf({ pacing: '标准' })}`;
  assert.match(standard, /参考区间 35–65 秒/);
  assert.match(standard, /4–8 镜/);
});

test('未知节奏回落到标准', () => {
  const text = `${systemOf({ pacing: '未知' })} ${userOf({ pacing: '未知' })}`;
  assert.match(text, /节奏：标准/);
  assert.match(text, /参考区间 35–65 秒/);
});

test('要求先估算 estimatedSeconds，再按估算拆镜', () => {
  const system = systemOf();
  assert.match(system, /先在 estimatedSeconds 里给出本集总时长/);
  assert.match(system, /再按这个时长拆镜头/);
  assert.match(system, /"estimatedSeconds":48/);
  assert.match(userOf(), /请先估算本集总时长 estimatedSeconds/);
});

test('故事超长时要求如实估算，而不是硬压进上限', () => {
  const system = systemOf({ maxSeconds: 120 });
  assert.match(system, /estimatedSeconds 也要如实填写（可以大于上限）/);
  assert.match(system, /平台会据此提示拆成多集/);
  assert.match(system, /镜头之和按硬上限安排/);
});

test('节奏区间和硬上限在窄上限时一致', () => {
  const system = systemOf({ pacing: '舒缓', maxSeconds: 30 });
  assert.match(system, /参考区间 30 秒/);
  assert.match(system, /如果剧情明显超过硬上限 30 秒/);
  assert.match(system, /如果 estimatedSeconds 超过硬上限 30 秒，镜头之和按硬上限安排/);
});

test('单镜上限跟随配置', () => {
  assert.match(systemOf({ maxShotSeconds: 8 }), /duration 是 2 到 8 的整数/);
});

test('旧版 targetSeconds 只作为上限，不再要求尽量接近', () => {
  const system = systemOf({ targetSeconds: 40 });
  assert.match(system, /旧版总时长上限 40 秒/);
  assert.match(system, /不要把它当作目标时长/);
  assert.match(userOf({ targetSeconds: 40 }), /旧版总时长上限：40 秒/);
  assert.equal(system.includes('尽量接近'), false);
  assert.equal(userOf({ targetSeconds: 40 }).includes('尽量接近'), false);
});

test('没有旧版 targetSeconds 时不提它', () => {
  assert.equal(systemOf().includes('旧版总时长上限'), false);
  assert.equal(userOf().includes('旧版总时长上限'), false);
});

test('故事原文放在 <story> 块里，并附带画幅与固定风格', () => {
  const user = userOf({ aspectRatio: '9:16 (Portrait)', style: '中国3D动画' });
  assert.match(user, /画幅：9:16 \(Portrait\)/);
  assert.match(user, /<story>\n雨夜，医生拦住家属。\n<\/story>/);
  assert.match(systemOf({ style: '中国3D动画' }), /画面风格已固定为「中国3D动画」/);
});

test('默认节奏是标准', () => {
  assert.match(userOf(), /节奏：标准/);
});

test('分镜提示词要求镜头之间的起幅落幅、轴线、正反打和自检', () => {
  const system = systemOf();
  assert.match(system, /把心理描写改成可见的动作和表情/);
  assert.match(system, /每一镜都要推进剧情或情绪/);
  assert.match(system, /起幅和落幅/);
  assert.match(system, /下一镜的起幅必须能由上一镜的落幅自然推出/);
  assert.match(system, /轴线一致/);
  assert.match(system, /正反打/);
  assert.match(system, /相邻两镜不要使用完全相同的景别 \+ 机位/);
  assert.match(system, /按「起始画面 → 动作发展 → 落幅」写/);
  assert.match(system, /位置优先用场景里的固定参照物/);
  assert.match(system, /拿不准就写 cut/);
  assert.match(system, /输出前自检相邻镜头/);
});
