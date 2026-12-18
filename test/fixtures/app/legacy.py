import os

FLASHBLOCKS = "wss://sepolia.flashblocks.base.org/ws"

def latest(w3):
    # block_number="pending" used to read preconfirmed state
    return w3.eth.get_block("pending")
