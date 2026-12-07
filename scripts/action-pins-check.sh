#!/usr/bin/env bash
# action-pins-check.sh — لا إجراءَ بعيداً بمرجعٍ متحرّك.
#
# القاعدة: كلُّ `uses:` لإجراءٍ بعيدٍ يُثبَّتُ على **SHA كاملٍ من 40 خانةً**، ويُسجَّلُ الوسمُ
# المقابلُ له في تعليقٍ على السطرِ نفسِه. الوسمُ (`@v4` · `@v7` · `@main`) يتحرّكُ بلا إشعار،
# وSHA لا يتحرّك. الإجراءاتُ المحلّيّةُ (`./…`) مستثناةٌ: لا تُسحَبُ من الخارج.
#
# الاستخدام:
#   bash scripts/action-pins-check.sh            # يفحص .github/workflows/**
#   bash scripts/action-pins-check.sh --self-test  # يثبتُ أنّ الكشفَ يعملُ (اختبارٌ سالب)
#
# الخروج: 0 = كلُّ الإجراءاتِ مثبَّتة · 1 = مرجعٌ متحرّكٌ أو صيغةٌ غيرُ مقروءة.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

check_tree() {
  local root="$1" bad=0 total=0 file line ref
  while IFS= read -r file; do
    while IFS= read -r line; do
      # استخرِجُ المرجعَ بعد آخرِ @ في سطرِ uses
      ref="${line##*@}"
      ref="${ref%%[[:space:]]*}"
      total=$((total + 1))
      if [[ ! "$ref" =~ ^[0-9a-f]{40}$ ]]; then
        printf '  ✗ %s: مرجعٌ متحرّكٌ «%s»\n' "${file#"$root"/}" "$ref"
        bad=$((bad + 1))
      fi
    done < <(grep -hoE 'uses:[[:space:]]*[^[:space:]#]+' "$file" | sed -E 's/^uses:[[:space:]]*//' | grep -v '^\./')
  done < <(find "$root/.github/workflows" -type f \( -name '*.yml' -o -name '*.yaml' \) | sort)
  printf '  الإجراءاتُ البعيدةُ المفحوصة: %d · غيرُ المثبَّتة: %d\n' "$total" "$bad"
  return $(( bad > 0 ? 1 : 0 ))
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/.github/workflows"
  printf 'jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n' > "$tmp/.github/workflows/bad.yml"
  if check_tree "$tmp" >/dev/null 2>&1; then
    echo '✗ الاختبارُ السالبُ فشل: مرجعٌ متحرّكٌ مرّ بلا كشف.'; exit 1
  fi
  printf 'jobs:\n  a:\n    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n      - uses: ./.github/actions/local\n' > "$tmp/.github/workflows/good.yml"
  rm "$tmp/.github/workflows/bad.yml"
  if ! check_tree "$tmp" >/dev/null 2>&1; then
    echo '✗ الاختبارُ السالبُ فشل: SHA مثبَّتٌ رُفِض.'; exit 1
  fi
  echo '✓ الاختبارُ السالبُ نجح: المتحرّكُ يُكشَفُ، والمثبَّتُ يمرّ.'
  exit 0
fi

echo 'فحصُ تثبيتِ الإجراءاتِ على SHA كامل:'
check_tree "$(pwd)" || { echo '✗ إجراءٌ بمرجعٍ متحرّك — التثبيتُ إلزاميّ.'; exit 1; }
echo '✓ كلُّ الإجراءاتِ البعيدةِ مثبَّتةٌ على SHA كامل.'
