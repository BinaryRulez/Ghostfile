/*
 * Ghostfile audio decoder: a thin C wrapper around FFmpeg's audio decoders,
 * compiled to WebAssembly by build.sh. Used for audio the browser cannot
 * decode itself (AC-3, E-AC-3, DTS, TrueHD...).
 *
 * Output is interleaved 32-bit float, in FFmpeg's channel order.
 * FFmpeg is LGPL 2.1+; see build.sh for the exact source and configuration.
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/channel_layout.h>
#include <libavutil/mem.h>

typedef struct {
    AVCodecContext *ctx;
    AVPacket *pkt;
    AVFrame *frame;
    float *out;
    int out_capacity; /* floats */
    int out_samples;  /* samples per channel in out */
    int channels;
    int rate;
} Dec;

static float sample_at(const AVFrame *f, int fmt, int ch, int i, int channels)
{
    switch (fmt) {
    case AV_SAMPLE_FMT_FLTP: return ((const float *)f->extended_data[ch])[i];
    case AV_SAMPLE_FMT_FLT:  return ((const float *)f->extended_data[0])[i * channels + ch];
    case AV_SAMPLE_FMT_S16P: return ((const int16_t *)f->extended_data[ch])[i] / 32768.0f;
    case AV_SAMPLE_FMT_S16:  return ((const int16_t *)f->extended_data[0])[i * channels + ch] / 32768.0f;
    case AV_SAMPLE_FMT_S32P: return ((const int32_t *)f->extended_data[ch])[i] / 2147483648.0f;
    case AV_SAMPLE_FMT_S32:  return ((const int32_t *)f->extended_data[0])[i * channels + ch] / 2147483648.0f;
    case AV_SAMPLE_FMT_DBLP: return (float)((const double *)f->extended_data[ch])[i];
    case AV_SAMPLE_FMT_DBL:  return (float)((const double *)f->extended_data[0])[i * channels + ch];
    case AV_SAMPLE_FMT_U8P:  return (((const uint8_t *)f->extended_data[ch])[i] - 128) / 128.0f;
    case AV_SAMPLE_FMT_U8:   return (((const uint8_t *)f->extended_data[0])[i * channels + ch] - 128) / 128.0f;
    default: return 0.0f;
    }
}

static int append_frame(Dec *d, const AVFrame *f)
{
    int channels = f->ch_layout.nb_channels;
    if (channels <= 0) return 0;
    if (d->out_samples && channels != d->channels) return 0; /* layout changed mid-batch: drop */
    d->channels = channels;
    d->rate = f->sample_rate;
    int need = (d->out_samples + f->nb_samples) * channels;
    if (need > d->out_capacity) {
        int cap = d->out_capacity ? d->out_capacity : 65536;
        while (cap < need) cap *= 2;
        float *grown = realloc(d->out, (size_t)cap * sizeof(float));
        if (!grown) return -1;
        d->out = grown;
        d->out_capacity = cap;
    }
    float *dst = d->out + (size_t)d->out_samples * channels;
    for (int i = 0; i < f->nb_samples; i++)
        for (int ch = 0; ch < channels; ch++)
            *dst++ = sample_at(f, f->format, ch, i, channels);
    d->out_samples += f->nb_samples;
    return 0;
}

Dec *dec_open(const char *name, const uint8_t *extradata, int extradata_size, int channels, int rate)
{
    const AVCodec *codec = avcodec_find_decoder_by_name(name);
    if (!codec) return NULL;
    Dec *d = calloc(1, sizeof(Dec));
    if (!d) return NULL;
    d->ctx = avcodec_alloc_context3(codec);
    d->pkt = av_packet_alloc();
    d->frame = av_frame_alloc();
    if (!d->ctx || !d->pkt || !d->frame) goto fail;
    if (extradata && extradata_size > 0) {
        d->ctx->extradata = av_mallocz(extradata_size + AV_INPUT_BUFFER_PADDING_SIZE);
        if (!d->ctx->extradata) goto fail;
        memcpy(d->ctx->extradata, extradata, extradata_size);
        d->ctx->extradata_size = extradata_size;
    }
    if (channels > 0) av_channel_layout_default(&d->ctx->ch_layout, channels);
    if (rate > 0) d->ctx->sample_rate = rate;
    d->ctx->request_sample_fmt = AV_SAMPLE_FMT_FLT;
    if (avcodec_open2(d->ctx, codec, NULL) < 0) goto fail;
    return d;
fail:
    avcodec_free_context(&d->ctx);
    av_packet_free(&d->pkt);
    av_frame_free(&d->frame);
    free(d);
    return NULL;
}

/* Decodes one packet and appends its samples to the output buffer.
 * Returns the number of samples per channel now in the buffer, or < 0 on a fatal error. */
int dec_decode(Dec *d, const uint8_t *data, int size)
{
    if (av_new_packet(d->pkt, size) < 0) return -1;
    memcpy(d->pkt->data, data, size);
    int ret = avcodec_send_packet(d->ctx, d->pkt);
    av_packet_unref(d->pkt);
    if (ret < 0 && ret != AVERROR(EAGAIN)) return d->out_samples; /* skip a broken packet */
    while ((ret = avcodec_receive_frame(d->ctx, d->frame)) >= 0) {
        if (append_frame(d, d->frame) < 0) return -1;
        av_frame_unref(d->frame);
    }
    return d->out_samples;
}

float *dec_output(Dec *d) { return d->out; }
int dec_output_samples(Dec *d) { return d->out_samples; }
int dec_channels(Dec *d) { return d->channels; }
int dec_rate(Dec *d) { return d->rate; }
void dec_clear_output(Dec *d) { d->out_samples = 0; }
void dec_flush(Dec *d) { avcodec_flush_buffers(d->ctx); d->out_samples = 0; }

void dec_close(Dec *d)
{
    if (!d) return;
    avcodec_free_context(&d->ctx);
    av_packet_free(&d->pkt);
    av_frame_free(&d->frame);
    free(d->out);
    free(d);
}
