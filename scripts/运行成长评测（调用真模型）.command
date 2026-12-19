#!/bin/zsh
set -eu
cd "${0:A:h:h}"
export PATH="${PATH}:/opt/homebrew/bin:/usr/local/bin"
export MONI_GROWTH_OPEN=1
echo "将使用真实模型和虚构文字，消耗模型额度。完成后自动打开本机报告。"
exec npm run growth
