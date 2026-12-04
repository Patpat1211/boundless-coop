// What the 44670/desmume-wasm fork references but doesn't define in its published source, and our hooks for the DS
// rooms (src/ds/emulator.ts): save states, and calling game functions while the game idles.
#include "types.h"
#include "utils/decrypt/decrypt.h"
#include "utils/decrypt/header.h"
#include "emufile.h"

extern int emuLastError;

// The fork strips secure-area decryption (it needs BIOS key data): accept already-decrypted dumps, reject encrypted ones
// with the same -1001 its site reports.
bool DecryptSecureArea(u8 *romheader, u8 *secure)
{
	int type = DetectRomType(*(Header *)romheader, (char *)secure);
	if (type == ROMTYPE_ENCRSECURE || type == ROMTYPE_INVALID)
	{
		emuLastError = -1001;
		return false;
	}
	return true;
}

// The mic is fed by wasm-port/main.cpp (Mic_ReadSample); these are the remaining hooks NDSSystem calls.
BOOL Mic_Init(void) { return TRUE; }
void Mic_Reset(void) {}
void mic_savestate(EMUFILE &os) { os.write_32LE(0); } // nothing to keep: input comes from the page
bool mic_loadstate(EMUFILE &is, int size) { is.fseek(size, SEEK_CUR); return true; }

#include <stdio.h>
// Save states to/from a memory buffer the page reads through stateGetPointer/stateGetSize.
#include <vector>
#include "emufile.h"
#include "saves.h"

static std::vector<u8> stateBuf;

extern "C" int stateSave()
{
	stateBuf.clear();
	EMUFILE_MEMORY os(&stateBuf);
	if (!savestate_save(os, 0)) return 0;
	stateBuf.resize(os.size());
	return (int)stateBuf.size();
}

extern "C" u8 *stateGetPointer(int size)
{
	if (size > 0) stateBuf.resize(size);
	return stateBuf.data();
}

extern "C" int stateLoad()
{
	EMUFILE_MEMORY is(&stateBuf);
	return savestate_load(is) ? 1 : 0;
}

// Calls an ARM9 game function between frames. Only while the ARM9 is halted waiting for an IRQ (the game's main
// loop is idle in its VBlank wait), so we never interleave with half-finished game code. Saves the whole CPU, sets
// r0-r3 (+ stack args), steps until the function returns to a sentinel LR, then restores. Returns r0, or 0xFFFFFFFF if
// the CPU wasn't idle, 0xFFFFFFFE on timeout.
#include "armcpu.h"
#include "MMU.h"

static u32 callArgs[16];
static u32 callStackTop;
extern "C" void setCallStack(u32 top) { callStackTop = top; }
extern "C" u32 *callArgsPointer() { return callArgs; }

static void jumpArm9(u32 adr)
{
	armcpu_t &c = NDS_ARM9;
	c.CPSR.bits.T = adr & 1;
	if (c.CPSR.bits.T)
	{
		adr &= ~1u;
		c.instruct_adr = adr; c.next_instruction = adr + 2; c.R[15] = adr + 4;
		c.instruction = _MMU_read16<ARMCPU_ARM9, MMU_AT_CODE>(adr);
	}
	else
	{
		adr &= ~3u;
		c.instruct_adr = adr; c.next_instruction = adr + 4; c.R[15] = adr + 8;
		c.instruction = _MMU_read32<ARMCPU_ARM9, MMU_AT_CODE>(adr);
	}
}

extern "C" u32 callArm9(u32 func, u32 nargs)
{
	if (!(NDS_ARM9.freeze & CPU_FREEZE_WAIT_IRQ)) return 0xFFFFFFFF;
	const u32 SENTINEL = 0x0BADC0D0;
	armcpu_t saved = NDS_ARM9;
	armcpu_t &c = NDS_ARM9;
	c.freeze = CPU_FREEZE_NONE;
	c.CPSR.bits.I = 1; // no IRQs mid-call; the saved state re-enables them as they were
	// Run on a stack the page picks (below the suspended main thread's SP): the idle thread we interrupt has only a
	// 200-byte stack, and going below it overwrites the main thread's saved context.
	if (!callStackTop) { NDS_ARM9 = saved; return 0xFFFFFFFD; }
	u32 sp = callStackTop & ~7u;
	for (u32 i = 4; i < nargs; i++) _MMU_write32<ARMCPU_ARM9>(sp + 4 * (i - 4), callArgs[i]);
	c.R[13] = sp;
	for (u32 i = 0; i < 4; i++) c.R[i] = callArgs[i];
	c.R[14] = SENTINEL;
	jumpArm9(func);
	u32 ret = 0xFFFFFFFE;
	for (int n = 0; n < 2000000; n++)
	{
		if (c.instruct_adr == SENTINEL) { ret = c.R[0]; break; }
		armcpu_exec<ARMCPU_ARM9>();
		// The scheduler doesn't run during the call, so finish divider/sqrt jobs at once (as the sequencer's exec() does).
		if (MMU.divRunning)
		{
			MMU_new.div.busy = 0;
			T1WriteLong(MMU.ARM9_REG, 0x2A0, (u32)MMU.divResult);
			T1WriteLong(MMU.ARM9_REG, 0x2A4, (u32)(MMU.divResult >> 32));
			T1WriteLong(MMU.ARM9_REG, 0x2A8, (u32)MMU.divMod);
			T1WriteLong(MMU.ARM9_REG, 0x2AC, (u32)(MMU.divMod >> 32));
			MMU.divRunning = FALSE;
		}
		if (MMU.sqrtRunning)
		{
			MMU_new.sqrt.busy = 0;
			T1WriteLong(MMU.ARM9_REG, 0x2B4, MMU.sqrtResult);
			MMU.sqrtRunning = FALSE;
		}
	}
	NDS_ARM9 = saved;
	return ret;
}


// Queues one call for the next ARM9 halt (the idle thread's wait-for-interrupt, from cp15.cpp). The result lands in
// callResult; callPending stays 1 until then.
static u32 queuedFunc, queuedArgs, callPending;
static u32 callResult;
// The call runs only if the word at guardAddr still holds guardValue then (e.g. the game's FieldSystem pointer, so a
// call on the overworld never runs once a battle has torn it down); 0xFFFFFFFC if not. guardAddr 0: no guard.
static u32 guardAddr, guardValue;
extern "C" void setCallGuard(u32 addr, u32 value) { guardAddr = addr; guardValue = value; }
extern "C" void queueArm9Call(u32 func, u32 nargs) { queuedFunc = func; queuedArgs = nargs; callPending = 1; }
extern "C" u32 arm9CallPending() { return callPending; }
extern "C" u32 arm9CallResult() { return callResult; }
void onArm9Halt()
{
	if (!callPending) return;
	callPending = 0;
	if (guardAddr && _MMU_read32<ARMCPU_ARM9>(guardAddr) != guardValue) { callResult = 0xFFFFFFFC; return; }
	callResult = callArm9(queuedFunc, queuedArgs);
}

// Action Replay codes from the page's Cheats box (src/cheats.ts), replacing any before: the hex of every code line, run
// by DeSmuME as one list each vblank. Returns 0 if they don't parse, or past its 1024 lines (which it doesn't check).
#include <string.h>
#include "cheatSystem.h"
extern "C" int setCheats(char *hex)
{
	while (cheats->getSize()) cheats->remove(0);
	if (strlen(hex) > MAX_XX_CODE * 16) return 0;
	return !*hex || cheats->add_AR(hex, (char *)"", TRUE);
}

// The site's Time of day setting: the DS's clock runs this many hours ahead of the real one (rtc.cpp's override).
#include <emscripten.h>
extern int rtcHourOverride;
extern "C" EMSCRIPTEN_KEEPALIVE void setClockHours(int hours) { rtcHourOverride = hours; }
