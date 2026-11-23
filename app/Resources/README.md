# Resources

## common-en.txt

19,339 common English words, one per line, lowercase: every word with a Zipf
frequency of 3.3 or more in the English data of
[wordfreq](https://github.com/rspeer/wordfreq) 3.1.1 by Robyn Speer.

The vocabulary check uses it as a precision guard: a recognized word that is common
English is not replaced by a vocabulary term unless the spelling also matches
closely (see `VocabFix.swift`).

License: the wordfreq data is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), and so is this
list, which is derived from it (wordfreq's English word list cut at Zipf 3.3,
most frequent first). It is the only file in this folder under that license.
