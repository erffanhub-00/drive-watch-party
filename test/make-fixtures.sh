#!/bin/sh
# Generate the binary test fixtures (not committed). Requires ffmpeg + iconv.
set -eu
cd "$(dirname "$0")/fixtures"

ffmpeg -y -v error -f lavfi -i testsrc2=size=640x360:rate=25:duration=30 \
  -f lavfi -i sine=frequency=440:duration=30 \
  -c:v libx264 -pix_fmt yuv420p -g 250 -c:a aac -shortest sample.mp4

ffmpeg -y -v error -i sample.mp4 -i en.srt -i en.ass \
  -map 0:v -map 0:a -map 1 -map 2 -c copy -c:s srt -c:s:1 ass sample-subs.mkv

ffmpeg -y -v error -i sample.mp4 -c copy sample-nosubs.mkv

ffmpeg -y -v error -f lavfi -i testsrc2=size=320x180:rate=25:duration=5 \
  -f lavfi -i sine=frequency=440:duration=5 \
  -c:v libx265 -pix_fmt yuv420p -c:a aac -shortest sample-hevc.mkv

ffmpeg -y -v error -f lavfi -i color=c=0x224466:size=640x360:duration=1 \
  -frames:v 1 poster.jpg

iconv -f UTF-8 -t WINDOWS-1256 fa.srt > fa-1256.srt
echo "fixtures ready"
