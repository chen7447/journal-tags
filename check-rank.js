"use strict";

function qRank(s) {
  return { Q1: 1, Q2: 2, Q3: 3, Q4: 4 }[s];
}
function ifRank(n) {
  n = Number(n);
  if (n >= 10) return 1;
  if (n >= 4) return 2;
  if (n >= 2) return 3;
  if (n >= 1) return 4;
  return 5;
}
function zoneRank(s) {
  const tail = String(s).slice(-2);
  return { "1区": 1, "2区": 2, "3区": 3, "4区": 4 }[tail];
}
function customInfo(key, value) {
  value = String(value).replace("类", "");
  const tagged = value.match(/(.+)\[rank=(\d)\]/);
  if (tagged) return { rank: Number(tagged[2]), key, value: tagged[1] };
  if ("ABCD".includes(value) && value.length === 1) {
    return { rank: value.charCodeAt(0) - 64, key, value };
  }
  const digit = value.match(/[1-5]/);
  if (digit) return { rank: Number(digit[0]), key, value };
  if (key.toUpperCase() === value.toUpperCase()) return { rank: 1, key, value: "" };
  return { rank: 1, key, value };
}

const cases = [
  ["sci Q1", qRank("Q1"), 1],
  ["sciif 12", ifRank(12), 1],
  ["sciif 0.8", ifRank(0.8), 5],
  ["sciBase 1区", zoneRank("中科院1区"), 1],
  ["custom rank tag", customInfo("x", "核心[rank=2]").rank, 2],
  ["custom A", customInfo("x", "A").rank, 1],
];
let failed = 0;
for (const [name, got, want] of cases) {
  if (got !== want) {
    console.error("FAIL", name, "got", got, "want", want);
    failed++;
  }
}
if (failed) process.exit(1);
console.log("ok", cases.length);
