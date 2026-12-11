/**
 * QuestionPrompt — the agent's question, as one large card above the chat input.
 *
 * The chat input under it stays: answers are given here, and the chat input
 * asks the agent about the question (`SessionPage`). The card reads top to
 * bottom: the pager (`‹ 1 of 4 ›`) and dismiss (×), the question as a large
 * title, the options split by hairlines, a row to type your own answer, then
 * Skip and Next under the thumb.
 *
 * A single-choice option answers on tap and moves on. Multi-choice options
 * toggle; Next moves on. Skip leaves the step unanswered (the agent decides)
 * and moves on. The last step sends every answer. × dismisses the whole
 * question. Rules live in `lib/session/question-prompt.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, TextInput, View, useWindowDimensions } from 'react-native';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { NEEDS_INPUT_PRIMARY_BUTTON, NEEDS_INPUT_PRIMARY_LABEL } from './needs-input-primary';
import { Icon } from '@/components/ui/icon';
import { PressableSurface } from '@/components/kortix/pressable-surface';
import { INPUT_FONT_FAMILY } from '@/components/kortix/pill-input';
import mobileType from '@/lib/ui/type-scale.json';
import { haptics } from '@/lib/haptics';
import { ArrowRightIcon, CaretLeftIcon, CaretRightIcon, CheckIcon, XIcon } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import {
  pickQuestionOption,
  questionStepAnswer,
  questionStepLabel,
} from '@/lib/session/question-prompt';
import type { QuestionAnswer, QuestionRequest } from '@/lib/session/types';

interface QuestionPromptProps {
  request: QuestionRequest;
  onReply: (requestId: string, answers: QuestionAnswer[]) => void | Promise<void>;
  onReject: (requestId: string) => void | Promise<void>;
  /** Focus the answer field at mount. */
  autoFocus?: boolean;
  /** The step on screen, so the host's chat input can name it in a clarification. */
  onStepChange?: (step: number) => void;
  /** Fill the parent's height: the options scroll, Skip and Next stay at the card's bottom. */
  fill?: boolean;
}

/** The options scroll inside the card past this share of the window height. */
const OPTIONS_MAX_HEIGHT_RATIO = 0.42;

export function QuestionPrompt({ request, onReply, onReject, autoFocus, onStepChange, fill = false }: QuestionPromptProps) {
  const tone = useTone();
  const colors = THEME[tone];
  const { height: windowHeight } = useWindowDimensions();

  const questions = request.questions;
  const [step, setStep] = useState(0);
  // The furthest step reached: the pager's › walks back up to it.
  const [furthest, setFurthest] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => []));
  const [drafts, setDrafts] = useState<string[]>(() => questions.map(() => ''));
  const [replying, setReplying] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(async (action: () => void | Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReplying(true);
    setError(null);
    try {
      await action();
      // The SDK removes the request; stay locked until the parent unmounts us.
    } catch {
      inFlight.current = false;
      setReplying(false);
      setError('Could not send your response. Please try again.');
    }
  }, []);

  const question = questions[step];
  const options = question?.options ?? [];
  const isMulti = question?.multiple ?? false;
  const showCustom = question?.custom !== false;
  const picked = answers[step] ?? [];
  const draft = drafts[step] ?? '';
  const isLast = step === questions.length - 1;
  const stepAnswer = question ? questionStepAnswer(question, picked, draft) : [];
  const canSend = stepAnswer.length > 0;
  const stepLabel = questionStepLabel(step, questions.length);

  /** Store this step's answer (empty when skipped), then step on or send them all. */
  const advance = useCallback(
    (answer: QuestionAnswer) => {
      if (inFlight.current) return;
      const next = answers.map((a, i) => (i === step ? answer : a));
      setAnswers(next);
      setDrafts((d) => d.map((v, i) => (i === step ? '' : v)));
      if (isLast) {
        void submit(() => onReply(request.id, next));
        return;
      }
      setStep(step + 1);
      setFurthest((f) => Math.max(f, step + 1));
    },
    [answers, step, isLast, onReply, request.id, submit],
  );

  const pick = useCallback(
    (label: string) => {
      if (!question || inFlight.current) return;
      haptics.selection();
      const next = pickQuestionOption(question, picked, label);
      if (isMulti) {
        setAnswers(answers.map((a, i) => (i === step ? next : a)));
        return;
      }
      advance(next);
    },
    [question, picked, isMulti, answers, step, advance],
  );

  const send = useCallback(() => {
    if (canSend) advance(stepAnswer);
  }, [canSend, advance, stepAnswer]);

  const skip = useCallback(() => advance([]), [advance]);

  const dismiss = useCallback(() => {
    void submit(() => onReject(request.id));
  }, [onReject, request.id, submit]);

  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);

  if (!question) return null;

  return (
    <View className={fill ? 'flex-1 px-3 pb-2' : 'px-3 pb-2 pt-1'}>
      <View
        className={`rounded-3xl border border-border bg-background pb-3 pt-2 shadow-sm shadow-black/5${fill ? ' flex-1' : ''}`}
      >
        {/* Pager on the left, dismiss on the right. No hit slop: neighbours'
            slops overlap and steal taps. */}
        <View className="flex-row items-center pl-2 pr-2">
          {stepLabel ? (
            <View className="flex-row items-center">
              <Button
                variant="ghost"
                size="icon-md"
                disabled={step === 0 || replying}
                onPress={() => { if (!inFlight.current) setStep(step - 1); }}
                accessibilityLabel="Previous question"
              >
                <Icon as={CaretLeftIcon} size={16} className="text-muted-foreground" />
              </Button>
              <Text
                className="font-roobert text-sm text-foreground"
                style={{ fontVariant: ['tabular-nums'] }}
                accessibilityLiveRegion="polite"
              >
                {stepLabel}
              </Text>
              <Button
                variant="ghost"
                size="icon-md"
                disabled={step >= furthest || replying}
                onPress={() => { if (!inFlight.current) setStep(step + 1); }}
                accessibilityLabel="Show next question"
              >
                <Icon as={CaretRightIcon} size={16} className="text-muted-foreground" />
              </Button>
            </View>
          ) : null}
          <View className="flex-1" />
          <Button
            variant="outline"
            size="icon-lg"
            className="rounded-full"
            disabled={replying}
            onPress={dismiss}
            accessibilityLabel="Dismiss question"
          >
            <Icon as={XIcon} size={18} className="text-foreground" />
          </Button>
        </View>

        <View className="gap-1 px-5 pb-1 pt-2">
          <Text className="font-roobert-medium text-xl leading-7 text-foreground" accessibilityRole="header">
            {question.question}
          </Text>
          {isMulti ? (
            <Text className="font-roobert text-sm text-muted-foreground">Select all that apply</Text>
          ) : null}
        </View>

        <ScrollView
          style={fill ? { flex: 1 } : { maxHeight: Math.round(windowHeight * OPTIONS_MAX_HEIGHT_RATIO) }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {options.map((opt, index) => {
            const isPicked = picked.includes(opt.label);
            return (
              <View key={opt.label}>
              {index > 0 ? <View className="mx-5 h-px bg-border" /> : null}
              <PressableSurface
                onPress={() => pick(opt.label)}
                accessibilityRole={isMulti ? 'checkbox' : 'button'}
                disabled={replying}
                accessibilityState={{ disabled: replying, ...(isMulti ? { checked: isPicked } : { selected: isPicked }) }}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  marginHorizontal: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 12,
                  borderRadius: 12,
                  backgroundColor: pressed ? colors.secondary : 'transparent',
                })}
              >
                <View className="flex-1 gap-0.5">
                  <Text className="font-roobert-medium text-base leading-6 text-foreground">{opt.label}</Text>
                  {opt.description ? (
                    <Text className="font-roobert text-sm leading-5 text-muted-foreground">
                      {opt.description}
                    </Text>
                  ) : null}
                </View>
                {/* The slot keeps its width, so a pick never shifts the text. */}
                <View className="w-5 items-center">
                  {isPicked ? <Icon as={CheckIcon} size={18} className="text-kortix-blue" /> : null}
                </View>
              </PressableSurface>
              </View>
            );
          })}

        {showCustom ? (
          <View className="mx-5 border-t border-border">
            <TextInput
              value={draft}
              editable={!replying}
              onChangeText={(t) => {
                if (!inFlight.current) setDrafts((d) => d.map((v, i) => (i === step ? t : v)));
              }}
              onSubmitEditing={send}
              placeholder="Type your answer"
              placeholderTextColor={colors.mutedForeground}
              // Never raises the keyboard on its own: a question arrives while the
              // user reads. The return key sends and keeps the focus, so the
              // keyboard stays for the next step.
              autoFocus={autoFocus}
              returnKeyType={isLast ? 'send' : 'next'}
              submitBehavior="submit"
              accessibilityLabel="Your answer"
              className="text-foreground"
              style={{
                fontFamily: INPUT_FONT_FAMILY,
                ...mobileType.conversation,
                minHeight: mobileType.conversation.lineHeight + 24,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            />
          </View>
        ) : null}
        </ScrollView>

        {error ? <Text variant="muted" className="px-5 pb-1">{error}</Text> : null}

        {/* Skip leaves the step to the agent; Next (Send on the last step) moves on. */}
        <View className="flex-row items-center gap-2 px-4 pt-2">
          <Button
            variant="outline"
            size="lg"
            className="flex-1 rounded-full"
            disabled={replying}
            onPress={skip}
            accessibilityLabel="Skip this question"
          >
            <Text>Skip</Text>
          </Button>
          <Button
            variant="default"
            size="lg"
            className={`flex-1 rounded-full ${NEEDS_INPUT_PRIMARY_BUTTON}`}
            onPress={send}
            disabled={replying || !canSend}
            accessibilityLabel={isLast ? 'Send answers' : 'Next question'}
          >
            <Text className={NEEDS_INPUT_PRIMARY_LABEL}>{isLast ? 'Send' : 'Next'}</Text>
            {isLast ? null : <Icon as={ArrowRightIcon} size={16} className={NEEDS_INPUT_PRIMARY_LABEL} />}
          </Button>
        </View>
      </View>
    </View>
  );
}
